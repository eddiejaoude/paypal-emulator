/**
 * The test helper's `start()` (packages/test, #1201): the process it boots
 * and everything it leaves behind.
 *
 * `start()` runs `next start` from a checkout's build. Here the checkout is
 * a fake one in a temporary directory, whose `next` is a few lines of Node
 * that answer the two routes `start()` reads (ready and wiring) plus one
 * that reports what the server was started with. So the spawn, the wait,
 * the environment, the stop and the clean-up are the real ones, and no
 * build is needed. The calls a started PayPal Emulator answers are held
 * against the real routes in test-helper-client.test.ts.
 */
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { start, type Emulator } from "@paypal-emulator/test";
import { freePort } from "../../packages/test/server.mjs";

const dirs: string[] = [];
const started: Emulator[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map((emulator) => emulator.stop()));
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "paypal-emulator-start-test-"));
  dirs.push(dir);
  return dir;
}

/**
 * What the fake server does once `start()` has spawned it. Every variant
 * first writes `boot.json` (its pid and the data directory it was given)
 * into the checkout, so a test can look for both after the server is gone.
 */
/**
 * The fake server's body for a checkout that serves: the two routes
 * `start()` reads, with `dataDir` (a JavaScript expression) as the data
 * directory its readiness answer names, plus `/started-with`.
 */
const serving = (dataDir: string) => `
const origin = new URL(process.env.PAYPAL_EMULATOR_MOCK_URL).origin;
const answers = {
  "/api/paypal-emulator/ready": { ready: true, mode: "offline", dataDir: ${dataDir} },
  "/api/paypal-emulator/wiring": {
    proxyBaseUrl: origin + "/api/paypal",
    emulatorBaseUrl: origin + "/api/mock",
    webhookId: "WH-MOCK-EP-EMULATOR",
    certUrl: origin + "/api/mock/v1/notifications/certs/CERT-TEST",
  },
  "/started-with": {
    cwd: process.cwd(),
    host: arg("-H"),
    env: Object.fromEntries(
      ["NODE_ENV", "PAYPAL_EMULATOR_E2E", "PAYPAL_ENVIRONMENT",
       "PAYPAL_EMULATOR_OFFLINE", "PAYPAL_EMULATOR_DATA_DIR",
       "PAYPAL_EMULATOR_MOCK_URL", "PAYPAL_EMULATOR_FORWARD_URL",
       "PAYPAL_EMULATOR_CATALOG_FILE"]
        .map((name) => [name, process.env[name] ?? null]),
    ),
  },
};
require("node:http")
  .createServer((req, res) => {
    const answer = answers[req.url];
    res.writeHead(answer ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(answer ?? { name: "NOT_FOUND" }));
  })
  .listen(Number(arg("-p")), arg("-H"));
`;

const BEHAVIOR = {
  serves: serving("process.env.PAYPAL_EMULATOR_DATA_DIR"),
  // What start() meets when another PayPal Emulator answers on the port it
  // spawned on: ready, but for a data directory that is not this call's.
  answersForAnother: serving(JSON.stringify("/somewhere/else")),
  // What start() meets when the checkout's build predates the readiness
  // answer's data directory, or a server that never names one holds the port.
  answersWithoutDataDir: serving("undefined"),
  // Booting, saying so, and never listening: the interval only keeps the
  // fake process alive.
  hangs: `
console.log("fake next: booting");
console.error("fake next: still loading the database");
setInterval(() => {}, 1000);
`,
  // What `next start` prints when the port is taken, then exit.
  exits: `
console.error("Error: listen EADDRINUSE: address already in use 127.0.0.1:" + arg("-p"));
process.exit(1);
`,
} as const;

/** A checkout with a build marker and a `next` that behaves as `behavior` says. */
function fakeCheckout(behavior: keyof typeof BEHAVIOR): string {
  const root = scratch();
  mkdirSync(join(root, ".next"));
  writeFileSync(join(root, ".next", "BUILD_ID"), "fake");
  const bin = join(root, "node_modules", "next", "dist", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "next"),
    `const { join } = require("node:path");
const args = process.argv.slice(2);
const arg = (flag) => args[args.indexOf(flag) + 1];
require("node:fs").writeFileSync(
  join(__dirname, "..", "..", "..", "..", "boot.json"),
  JSON.stringify({ pid: process.pid, dataDir: process.env.PAYPAL_EMULATOR_DATA_DIR }),
);
${BEHAVIOR[behavior]}`,
  );
  return root;
}

function bootOf(root: string): { pid: number; dataDir: string } {
  return JSON.parse(readFileSync(join(root, "boot.json"), "utf8")) as {
    pid: number;
    dataDir: string;
  };
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** True when nothing listens on `port`: a listen on it succeeds. */
async function isFree(port: number): Promise<boolean> {
  const server = createServer();
  server.listen(port, "127.0.0.1");
  try {
    await once(server, "listening");
  } catch {
    return false;
  }
  server.close();
  await once(server, "close");
  return true;
}

async function startedWith(emulator: Emulator) {
  const res = await fetch(`${emulator.baseUrl}/started-with`);
  return (await res.json()) as {
    cwd: string;
    host: string;
    env: Record<string, string | null>;
  };
}

/** `start()`, stopped after the test whatever happens in it. */
async function startTracked(options: Parameters<typeof start>[0]) {
  const emulator = await start(options);
  started.push(emulator);
  return emulator;
}

describe("start() and stop()", () => {
  it("boots a server that answers, and stop() leaves no process, no listening port and no data directory", async () => {
    const root = fakeCheckout("serves");
    const emulator = await startTracked({ root });
    const { pid } = bootOf(root);

    expect(emulator.baseUrl).toBe(`http://127.0.0.1:${emulator.port}`);
    expect(emulator.apiBase).toBe(`${emulator.baseUrl}/api/paypal`);
    expect(emulator.webhookId).toBe("WH-MOCK-EP-EMULATOR");
    expect(existsSync(emulator.dataDir)).toBe(true);
    expect(isRunning(pid)).toBe(true);
    expect(await isFree(emulator.port)).toBe(false);

    await emulator.stop();

    expect(isRunning(pid)).toBe(false);
    expect(await isFree(emulator.port)).toBe(true);
    expect(existsSync(emulator.dataDir)).toBe(false);
    // Calling it again is the same stop, not a second one.
    await expect(emulator.stop()).resolves.toBeUndefined();
  });

  it("gives two parallel starts their own port and their own data directory", async () => {
    const root = fakeCheckout("serves");
    const [first, second] = await Promise.all([
      startTracked({ root }),
      startTracked({ root }),
    ]);
    expect(first.port).not.toBe(second.port);
    expect(first.dataDir).not.toBe(second.dataDir);
    expect((await startedWith(first)).env.PAYPAL_EMULATOR_DATA_DIR).toBe(
      first.dataDir,
    );
    expect((await startedWith(second)).env.PAYPAL_EMULATOR_DATA_DIR).toBe(
      second.dataDir,
    );
  });

  it("starts the server in the checkout, on loopback, offline, as a production server, with every file in its own directory", async () => {
    const root = fakeCheckout("serves");
    const emulator = await startTracked({
      root,
      forwardUrl: "http://127.0.0.1:3000/api/webhooks/paypal",
    });
    const { cwd, host, env } = await startedWith(emulator);
    // A process reports its directory resolved: /var is /private/var on macOS.
    expect(cwd).toBe(realpathSync(root));
    expect(host).toBe("127.0.0.1");
    expect(env).toEqual({
      NODE_ENV: "production",
      PAYPAL_EMULATOR_E2E: "",
      PAYPAL_ENVIRONMENT: "",
      PAYPAL_EMULATOR_OFFLINE: "1",
      PAYPAL_EMULATOR_DATA_DIR: emulator.dataDir,
      PAYPAL_EMULATOR_MOCK_URL: `${emulator.baseUrl}/api/mock`,
      PAYPAL_EMULATOR_FORWARD_URL: "http://127.0.0.1:3000/api/webhooks/paypal",
      PAYPAL_EMULATOR_CATALOG_FILE: join(emulator.dataDir, "paypal.catalog.ts"),
    });
  });

  it("with no forwardUrl, blanks the forward target and the test-only route switches the test runner had", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "http://localhost:3000/hooks");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("PAYPAL_EMULATOR_E2E", "1");
    const emulator = await startTracked({ root: fakeCheckout("serves") });
    const { env } = await startedWith(emulator);
    expect(env.PAYPAL_EMULATOR_FORWARD_URL).toBe("");
    expect(env.NODE_ENV).toBe("production");
    expect(env.PAYPAL_EMULATOR_E2E).toBe("");
  });

  it("serves on the port it is given, and keeps a data directory it was given", async () => {
    const dataDir = scratch();
    const port = await freePort();
    const emulator = await startTracked({
      root: fakeCheckout("serves"),
      port,
      dataDir,
    });
    expect(emulator.port).toBe(port);
    expect(emulator.dataDir).toBe(dataDir);
    await emulator.stop();
    expect(existsSync(dataDir)).toBe(true);
  });

  it("resolves a relative data directory against the test's working directory, not the checkout's", async () => {
    const cwd = scratch();
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    const emulator = await startTracked({
      root: fakeCheckout("serves"),
      dataDir: "emulator-data",
    });
    expect(emulator.dataDir).toBe(join(cwd, "emulator-data"));
    expect((await startedWith(emulator)).env.PAYPAL_EMULATOR_DATA_DIR).toBe(
      join(cwd, "emulator-data"),
    );
  });

  it("stops the server when the test process exits without calling stop()", async () => {
    const root = fakeCheckout("serves");
    // A separate Node process, because the exit under test is a whole
    // process's. It starts PayPal Emulator and exits at once.
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { start } from "@paypal-emulator/test";
         await start({ root: ${JSON.stringify(root)} });
         process.exit(0);`,
      ],
      { cwd: process.cwd(), encoding: "utf8", timeout: 20_000 },
    );
    expect(child.stderr).toBe("");
    expect(child.status).toBe(0);
    const { pid, dataDir } = bootOf(root);
    // The exit hook sends SIGKILL and the process ends at once, without
    // waiting: the server is gone, but the system reaps it a moment later,
    // and until then a signal 0 still finds its pid.
    await expect.poll(() => isRunning(pid)).toBe(false);
    expect(existsSync(dataDir)).toBe(false);
  });

  it.each(["SIGINT", "SIGTERM"] as const)(
    "on %s, stops every server and removes its data directory, then ends by that signal",
    async (signal) => {
      const roots = [fakeCheckout("serves"), fakeCheckout("serves")];
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { start } from "@paypal-emulator/test";
           await Promise.all(${JSON.stringify(roots)}.map((root) => start({ root })));
           process.kill(process.pid, ${JSON.stringify(signal)});
           setInterval(() => {}, 1000);`,
        ],
        { cwd: process.cwd(), encoding: "utf8", timeout: 20_000 },
      );
      expect(child.stderr).toBe("");
      expect(child.signal).toBe(signal);
      for (const root of roots) {
        const { pid, dataDir } = bootOf(root);
        // Killed without waiting, as on exit: see the exit case above.
        await expect.poll(() => isRunning(pid)).toBe(false);
        expect(existsSync(dataDir)).toBe(false);
      }
    },
  );

  it("on a signal the caller handles too, cleans up before that handler runs and leaves ending the process to it", async () => {
    const root = fakeCheckout("serves");
    // The caller's handler, added after start(), still runs after the
    // helper's clean-up, then ends the process its own way. Raised again,
    // the signal would end it first.
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { existsSync } from "node:fs";
         import { start } from "@paypal-emulator/test";
         const emulator = await start({ root: ${JSON.stringify(root)} });
         process.once("SIGTERM", () => {
           console.log(existsSync(emulator.dataDir) ? "left behind" : "cleaned up");
           process.exit(0);
         });
         process.kill(process.pid, "SIGTERM");
         setInterval(() => {}, 1000);`,
      ],
      { cwd: process.cwd(), encoding: "utf8", timeout: 20_000 },
    );
    expect(child.stderr).toBe("");
    expect(child.stdout).toBe("cleaned up\n");
    expect(child.status).toBe(0);
    await expect.poll(() => isRunning(bootOf(root).pid)).toBe(false);
  });

  it.each([
    ["SIGINT", "before start()"],
    ["SIGINT", "after start()"],
    ["SIGTERM", "before start()"],
    ["SIGTERM", "after start()"],
  ] as const)(
    "on %s with a signal-exit style hook registered %s, still ends by that signal, with the hook run and nothing left",
    async (signal, order) => {
      const root = fakeCheckout("serves");
      // A listener that behaves as signal-exit's does (loaded by execa,
      // write-file-atomic and others): appended with process.on, it raises
      // the signal again only when it is the last listener left. The
      // helper's listener has to be gone by then, or each waits for the
      // other and the process never ends. The test owns these lines rather
      // than importing signal-exit, which the repository does not declare.
      const hook = `process.on(${JSON.stringify(signal)}, defer);`;
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { writeSync } from "node:fs";
           const defer = (sig) => {
             if (process.listenerCount(sig) > 1) return;
             writeSync(1, "hook ran: " + sig + "\\n");
             process.removeListener(sig, defer);
             process.kill(process.pid, sig);
           };
           import { start } from "@paypal-emulator/test";
           ${order === "before start()" ? hook : ""}
           await start({ root: ${JSON.stringify(root)} });
           ${order === "after start()" ? hook : ""}
           process.kill(process.pid, ${JSON.stringify(signal)});
           setInterval(() => {}, 1000);`,
        ],
        {
          cwd: process.cwd(),
          encoding: "utf8",
          timeout: 10_000,
          // A process that ignores the signal under test must not outlive
          // the test: this one it cannot ignore.
          killSignal: "SIGKILL",
        },
      );
      expect(child.stderr).toBe("");
      expect(child.signal).toBe(signal);
      expect(child.stdout).toBe(`hook ran: ${signal}\n`);
      const { pid, dataDir } = bootOf(root);
      await expect.poll(() => isRunning(pid)).toBe(false);
      expect(existsSync(dataDir)).toBe(false);
    },
  );

  it("keeps one exit listener for eleven live servers, so Node prints no listener warning", () => {
    const root = fakeCheckout("serves");
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { start } from "@paypal-emulator/test";
         const started = await Promise.all(
           Array.from({ length: 11 }, () => start({ root: ${JSON.stringify(root)} })),
         );
         console.log(JSON.stringify(started.map((emulator) => emulator.dataDir)));
         process.exit(0);`,
      ],
      { cwd: process.cwd(), encoding: "utf8", timeout: 30_000 },
    );
    expect(child.stderr).toBe("");
    expect(child.status).toBe(0);
    const dataDirs = JSON.parse(child.stdout) as string[];
    expect(dataDirs).toHaveLength(11);
    for (const dataDir of dataDirs) expect(existsSync(dataDir)).toBe(false);
  });
});

describe("start() when PayPal Emulator does not become ready", () => {
  it("rejects past the timeout, naming the port and the last lines of output, and leaves nothing behind", async () => {
    const root = fakeCheckout("hangs");
    // A real 600 ms: the wait polls a real socket against the wall clock,
    // which fake timers cannot drive.
    const failure = start({ root, timeoutMs: 600 });
    await expect(failure).rejects.toThrow(
      /^PayPal Emulator on port \d+ did not become ready: PayPal Emulator did not answer within 0\.6 s \(last: ECONNREFUSED\)\. Last lines of its output:\n {2}fake next: booting\n {2}fake next: still loading the database$/,
    );
    const { pid, dataDir } = bootOf(root);
    expect(isRunning(pid)).toBe(false);
    expect(existsSync(dataDir)).toBe(false);
  });

  it("rejects at once when the server exits while booting, with what it printed", async () => {
    const root = fakeCheckout("exits");
    const error = await start({ root }).then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : "";
    const port = /on port (\d+)/.exec(message)?.[1];
    expect(message).toBe(
      `PayPal Emulator on port ${port} did not become ready: PayPal Emulator exited before it answered. ` +
        `Last lines of its output:\n  Error: listen EADDRINUSE: address already in use 127.0.0.1:${port}`,
    );
    expect(existsSync(bootOf(root).dataDir)).toBe(false);
  });

  it("refuses a port another server already holds, before spawning, and sends that server nothing", async () => {
    // Another PayPal Emulator (a developer's npm run dev, say) answering
    // ready and wiring on the port the caller names.
    const received: string[] = [];
    const other = createHttpServer((req, res) => {
      received.push(`${req.method} ${req.url}`);
      const origin = `http://${req.headers.host}`;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ready: true,
          mode: "offline",
          dataDir: "/developer/.paypal-emulator",
          proxyBaseUrl: `${origin}/api/paypal`,
          emulatorBaseUrl: `${origin}/api/mock`,
          webhookId: "WH-OTHER",
          certUrl: `${origin}/api/mock/v1/notifications/certs/CERT-OTHER`,
        }),
      );
    });
    other.listen(0, "127.0.0.1");
    await once(other, "listening");
    try {
      const address = other.address();
      const port = address && typeof address === "object" ? address.port : 0;
      // The checkout's server fails to listen, as `next start` does on a
      // taken port, but only after the other server has answered.
      const root = fakeCheckout("exits");
      await expect(start({ root, port })).rejects.toThrow(
        `Port ${port} on 127.0.0.1 is already in use, so start() did not start PayPal Emulator there. Stop what is listening on it, or leave port out to get a free one.`,
      );
      expect(received).toEqual([]);
      expect(existsSync(join(root, "boot.json"))).toBe(false);
    } finally {
      other.close();
      await once(other, "close");
    }
  });

  it("rejects when the server ready on its port is not the one it spawned, and leaves nothing behind", async () => {
    // The port start() chose is free when chosen and closed again before
    // the server binds it: whoever binds it first answers ready.
    const root = fakeCheckout("answersForAnother");
    const error = await start({ root }).then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(Error);
    const { pid, dataDir } = bootOf(root);
    const message = error instanceof Error ? error.message : "";
    const port = /on port (\d+)/.exec(message)?.[1];
    expect(message).toBe(
      `PayPal Emulator on port ${port} did not become ready: Another server answers on port ${port}: ` +
        `its readiness answer names the data directory /somewhere/else, not ${dataDir}, so it is not the server just started. ` +
        "It wrote no output.",
    );
    expect(isRunning(pid)).toBe(false);
    expect(existsSync(dataDir)).toBe(false);
  });

  it("when the ready answer names no data directory, names both causes and the rebuild, and leaves nothing behind", async () => {
    const root = fakeCheckout("answersWithoutDataDir");
    const error = await start({ root }).then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(Error);
    const { pid, dataDir } = bootOf(root);
    const message = error instanceof Error ? error.message : "";
    const port = /on port (\d+)/.exec(message)?.[1];
    expect(message).toBe(
      `PayPal Emulator on port ${port} did not become ready: The server on port ${port} answered ready but names no data directory, ` +
        "so it is not known to be the one just started: either another server holds the port, or the build in the checkout predates this check. " +
        "Run npm run build in the checkout, then try again. It wrote no output.",
    );
    expect(isRunning(pid)).toBe(false);
    expect(existsSync(dataDir)).toBe(false);
  });

  it("refuses a checkout with no build before starting anything", async () => {
    const root = scratch();
    await expect(start({ root })).rejects.toThrow(
      `No PayPal Emulator build found in ${root}. Run npm run build there, then call start() again.`,
    );
  });

  it("without root, names the directory it could not find the package from, and the way out", async () => {
    // A directory with no node_modules: nothing there installs the helper.
    const cwd = scratch();
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
    await expect(start()).rejects.toThrow(
      `start() could not find @paypal-emulator/test from ${cwd}, so it does not know which PayPal Emulator checkout to start. Run the tests from the project that installs it, or pass root: the path of your PayPal Emulator checkout.`,
    );
  });
});

describe("start() arguments", () => {
  it.each([
    ["port 0", { port: 0 }, /port 0: pass a whole number from 1 to 65535/],
    ["port 65536", { port: 65_536 }, /port 65536/],
    ["a fractional port", { port: 3000.5 }, /port 3000\.5/],
    ["a negative timeout", { timeoutMs: -1 }, /timeoutMs -1/],
    [
      "a timeout that is not a number",
      { timeoutMs: Number.NaN },
      /timeoutMs NaN/,
    ],
    [
      "a forward target that is not http",
      { forwardUrl: "ftp://127.0.0.1/hooks" },
      /forwardUrl "ftp:\/\/127\.0\.0\.1\/hooks"/,
    ],
    [
      "a forward target that is not a URL",
      { forwardUrl: "localhost:3000/hooks" },
      /forwardUrl "localhost:3000\/hooks"/,
    ],
  ])(
    "refuses %s with a TypeError, before spawning",
    async (_, options, message) => {
      const root = fakeCheckout("serves");
      const failure = start({ root, ...options });
      await expect(failure).rejects.toThrow(TypeError);
      await expect(failure).rejects.toThrow(message);
      expect(existsSync(join(root, "boot.json"))).toBe(false);
    },
  );
});
