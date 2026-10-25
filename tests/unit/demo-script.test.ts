/**
 * Tests for `npm run demo` (scripts/demo.mjs, #1030).
 *
 * The contract that matters is supervision: one child failing (a port in
 * use) must stop the other and end the run non-zero with the failing
 * child's own error printed, and Ctrl+C must leave nothing behind, including
 * the server worker `next dev` forks under npm. Real processes are spawned
 * (`node -e`), never the two dev servers, so the cases run in milliseconds
 * and bind no port.
 */
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { demoChildren, supervise } from "../../scripts/demo.mjs";

const pidsToReap: number[] = [];

afterEach(() => {
  // A failed assertion must not leave a test process running.
  for (const pid of pidsToReap.splice(0)) {
    if (alive(pid)) process.kill(pid, "SIGKILL");
  }
});

/**
 * Whether `pid` is a live process. Asked of `ps` rather than of
 * `process.kill(pid, 0)`: a killed grandchild is re-parented to init and can
 * sit as a zombie for a moment before it is reaped, and a zombie answers the
 * signal check while holding no port and running nothing.
 */
function alive(pid: number): boolean {
  const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
  });
  const state = ps.stdout.trim();
  return state !== "" && !state.startsWith("Z");
}

/**
 * A writable that keeps what was written, for asserting on output, and
 * resolves `waitFor` from the write that first matches, not from a sleep.
 */
interface Captured {
  stream: PassThrough;
  text: () => string;
  waitFor: (pattern: RegExp) => Promise<RegExpExecArray>;
}

function capture(): Captured {
  const stream = new PassThrough();
  const chunks: string[] = [];
  stream.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
  const text = () => chunks.join("");
  const waitFor = (pattern: RegExp) => {
    const { promise, resolve } = Promise.withResolvers<RegExpExecArray>();
    const check = () => {
      const match = pattern.exec(text());
      if (!match) return;
      stream.off("data", check);
      resolve(match);
    };
    // After the keeping listener above, so `text()` already holds the chunk.
    stream.on("data", check);
    check();
    return promise;
  };
  return { stream, text, waitFor };
}

/** A child spec running `code` in a fresh Node. */
function node(name: string, code: string) {
  return {
    name,
    command: process.execPath,
    args: ["-e", code],
    cwd: process.cwd(),
    env: { ...process.env },
  };
}

/** A process that runs until it is killed. */
const FOREVER = "setInterval(() => {}, 1000)";

/**
 * A process that starts a grandchild, prints the grandchild's pid, and runs
 * until killed: the shape of npm → next dev → the forked server worker.
 */
const WITH_GRANDCHILD = `
  const { spawn } = require("node:child_process");
  const grandchild = spawn(process.execPath, ["-e", ${JSON.stringify(FOREVER)}], { stdio: "inherit" });
  console.log("grandchild " + grandchild.pid);
  ${FOREVER};
`;

describe("demoChildren", () => {
  it("pins PayPal Emulator offline with the storefront's handler as the forward target", () => {
    const [paypalEmulator, store] = demoChildren("/repo", {
      PATH: "/bin",
      PAYPAL_EMULATOR_OFFLINE: "0",
      PAYPAL_EMULATOR_FORWARD_URL: "http://127.0.0.1:3000/hook",
    });

    // A value already in the shell is overridden: the command promises the
    // offline loop whatever the developer's environment says.
    expect(paypalEmulator).toMatchObject({
      name: "paypal-emulator",
      command: "npm",
      args: ["run", "dev"],
      cwd: "/repo",
      env: {
        PATH: "/bin",
        PAYPAL_EMULATOR_OFFLINE: "1",
        PAYPAL_EMULATOR_FORWARD_URL:
          "http://127.0.0.1:2998/api/webhooks/paypal",
      },
    });
    expect(store).toMatchObject({
      name: "store",
      args: ["run", "dev"],
      cwd: join("/repo", "examples", "nextjs-checkout"),
    });
    // The storefront is an independent project: it is given the caller's
    // environment, not PayPal Emulator's pins.
    expect(store?.env).toEqual({
      PATH: "/bin",
      PAYPAL_EMULATOR_OFFLINE: "0",
      PAYPAL_EMULATOR_FORWARD_URL: "http://127.0.0.1:3000/hook",
    });
  });
});
// Real processes: each case starts two or three Node runtimes, which under
// the full parallel suite takes seconds rather than the milliseconds it
// takes alone, so the default 5s budget is too tight to mean anything.
describe("supervise", { timeout: 30_000 }, () => {
  it("stops the other child and ends non-zero when one fails, printing its error", async () => {
    const out = capture();
    const err = capture();
    const run = supervise(
      [
        node(
          "store",
          'console.error("Error: listen EADDRINUSE 127.0.0.1:2998"); process.exit(3)',
        ),
        node("paypal-emulator", WITH_GRANDCHILD),
      ],
      { stdout: out.stream, stderr: err.stream },
    );
    pidsToReap.push(...run.pids);

    expect(await run.done).toBe(3);

    // Each line is prefixed with its child's name, padded to one width, and
    // the error comes before the line saying the run stopped because of it.
    const errors = err.text();
    expect(errors).toContain(
      "store           | Error: listen EADDRINUSE 127.0.0.1:2998",
    );
    expect(errors.indexOf("EADDRINUSE")).toBeLessThan(
      errors.indexOf("store           | stopped (exit code 3)"),
    );
    for (const pid of run.pids) expect(alive(pid)).toBe(false);
  });

  it("ends non-zero when a dev server exits with code 0 on its own", async () => {
    const quiet = capture();
    const run = supervise(
      [node("store", "process.exit(0)"), node("paypal-emulator", FOREVER)],
      {
        stdout: quiet.stream,
        stderr: quiet.stream,
      },
    );
    pidsToReap.push(...run.pids);

    expect(await run.done).toBe(1);
  });

  it("leaves no process behind on stop, grandchildren included, and ends with 0", async () => {
    const out = capture();
    const run = supervise(
      [node("paypal-emulator", WITH_GRANDCHILD), node("store", FOREVER)],
      {
        stdout: out.stream,
        stderr: out.stream,
      },
    );
    pidsToReap.push(...run.pids);
    const grandchild = Number((await out.waitFor(/grandchild (\d+)/))[1]);
    pidsToReap.push(grandchild);
    expect(out.text()).toContain(`paypal-emulator | grandchild ${grandchild}`);

    run.stop();

    expect(await run.done).toBe(0);
    for (const pid of [...run.pids, grandchild]) expect(alive(pid)).toBe(false);
  });

  it("kills a child that ignores SIGTERM once the grace period is over", async () => {
    const quiet = capture();
    const run = supervise(
      [
        node(
          "stubborn",
          `process.on("SIGTERM", () => {}); console.log("ready"); ${FOREVER}`,
        ),
      ],
      // A real 200ms grace, not fake timers: the SIGKILL has to reach a real
      // process for the assertion below to mean anything.
      { stdout: quiet.stream, stderr: quiet.stream, graceMs: 200 },
    );
    pidsToReap.push(...run.pids);
    // Stop only once the handler is installed, or SIGTERM would land first.
    await quiet.waitFor(/ready/);

    run.stop();

    expect(await run.done).toBe(0);
    for (const pid of run.pids) expect(alive(pid)).toBe(false);
  });

  it("kills at once on a second stop instead of waiting out the grace", async () => {
    const quiet = capture();
    const run = supervise(
      [
        node(
          "stubborn",
          `process.on("SIGTERM", () => {}); console.log("ready"); ${FOREVER}`,
        ),
      ],
      // A grace longer than this describe's timeout: only the second stop
      // can end the run in time.
      { stdout: quiet.stream, stderr: quiet.stream, graceMs: 60_000 },
    );
    pidsToReap.push(...run.pids);
    await quiet.waitFor(/ready/);

    run.stop();
    run.stop();

    expect(await run.done).toBe(0);
    for (const pid of run.pids) expect(alive(pid)).toBe(false);
  });

  it("ends non-zero when a command cannot be started at all", async () => {
    const err = capture();
    const run = supervise(
      [
        {
          name: "missing",
          command: join(tmpdir(), "paypal-emulator-demo-no-such-command"),
          args: [],
          cwd: process.cwd(),
          env: { ...process.env },
        },
        node("paypal-emulator", FOREVER),
      ],
      { stdout: err.stream, stderr: err.stream },
    );
    pidsToReap.push(...run.pids);

    expect(await run.done).toBe(1);
    expect(err.text()).toContain("missing         | could not start:");
    for (const pid of run.pids) expect(alive(pid)).toBe(false);
  });
});
