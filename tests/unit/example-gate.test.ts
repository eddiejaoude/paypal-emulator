/**
 * Tests for scripts/example-gate.mjs, which runs the example apps' checks in
 * `.husky/pre-push` (#1288).
 *
 * The contract is the decision: which changed paths run which example's
 * Playwright suite, that an unknown change set runs every suite rather than
 * none, and that an example directory the list does not name is refused
 * rather than silently never checked. Also the lock, because it is what
 * keeps a gate run and a guarded agent run from starting servers side by
 * side. What the suites themselves prove is theirs; what the hook does with
 * the script's exit code is tests/unit/pre-push-hook.test.ts.
 */
import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  EXAMPLES,
  SHARED_TRIGGERS,
  acquireLock,
  exampleListProblems,
  planE2e,
  releaseLock,
} from "../../scripts/example-gate.mjs";

const CHECKOUT = "examples/nextjs-checkout";
const LOGIN = "examples/nextjs-login";
const BASE = "origin/main";

/** The examples whose suite the plan runs for `paths`. */
const selected = (paths: string[]) =>
  planE2e({ base: BASE, paths })
    .filter((p) => p.run)
    .map((p) => p.dir);

describe("example-gate e2e triggers: which paths select which example", () => {
  it.each([
    ["the provider", "lib/emulator/login.ts"],
    ["the oauth handler", "lib/emulator/handlers/oauth.ts"],
    ["the identity handler", "lib/emulator/handlers/identity.ts"],
    ["the consent page", "app/connect/page.tsx"],
    ["the consent Server Action", "app/actions/login.ts"],
    ["the consent form", "components/login/consent-form.tsx"],
    ["the log redaction", "lib/redact.ts"],
    ["the route the token call reaches", "app/api/paypal/[...path]/route.ts"],
    ["the proxy in front of every request", "proxy.ts"],
    ["the example's own source", "examples/nextjs-login/src/lib/auth.ts"],
    ["the example's lockfile", "examples/nextjs-login/package-lock.json"],
  ])("%s (%s) runs nextjs-login's suite and not the checkout's", (_n, path) => {
    expect(selected([path])).toEqual([LOGIN]);
  });

  it("a change inside the checkout demo runs its suite and not the login example's", () => {
    // Its suite drives a stub, so the emulator's provider is not a trigger.
    expect(selected(["examples/nextjs-checkout/src/app/page.tsx"])).toEqual([
      CHECKOUT,
    ]);
    expect(selected(["lib/emulator/login.ts"])).not.toContain(CHECKOUT);
  });

  it("a change to the gate script runs every example's suite", () => {
    expect(SHARED_TRIGGERS).toEqual(["scripts/example-gate.mjs"]);
    expect(selected(["scripts/example-gate.mjs"])).toEqual([CHECKOUT, LOGIN]);
  });

  it("one path per example runs both, in list order", () => {
    expect(
      selected(["README.md", "lib/redact.ts", "examples/nextjs-checkout/x"]),
    ).toEqual([CHECKOUT, LOGIN]);
  });

  it.each([
    ["a root doc", "README.md"],
    ["an unrelated emulator page", "app/dashboard/page.tsx"],
    ["an unrelated Server Action", "app/actions/order.ts"],
    ["a sibling file sharing a directory trigger's prefix", "lib/emulator.ts"],
    ["a sibling sharing a file trigger's prefix", "lib/redact.test.ts"],
    ["a file trigger's name as a directory", "lib/redact.ts/extra"],
    ["the root test of the provider", "tests/unit/emulator-login.test.ts"],
    ["another gate script", "scripts/audit-gate.mjs"],
  ])("%s (%s) runs neither suite", (_n, path) => {
    expect(selected([path])).toEqual([]);
  });

  it("a path under an example directory the list does not name selects nothing", () => {
    // Not even the listed example its name starts with: a trigger is a
    // directory, so examples/nextjs-login/ never matches examples/nextjs-login-v2/.
    // That directory is refused by exampleListProblems before any decision.
    expect(
      selected([
        "examples/nextjs-login-v2/src/app/page.tsx",
        "examples/nextjs-unknown/package.json",
      ]),
    ).toEqual([]);
  });

  it("a branch with no changes skips both, saying so", () => {
    const plan = planE2e({ base: BASE, paths: [] });

    expect(plan.map((p) => p.run)).toEqual([false, false]);
    expect(plan[0]?.reason).toContain("SKIPPED: none of the 0 files");
  });
});

describe("example-gate e2e reasons: a skipped suite says why", () => {
  it("names the base, how many files changed, and every trigger nothing matched", () => {
    const [checkout, login] = planE2e({
      base: BASE,
      paths: ["README.md", "app/dashboard/page.tsx"],
    });

    expect(checkout?.reason).toBe(
      `SKIPPED: none of the 2 files ${BASE}...HEAD changes is under its triggers (examples/nextjs-checkout/, scripts/example-gate.mjs).`,
    );
    for (const trigger of [
      "examples/nextjs-login/",
      "lib/emulator/",
      "app/connect/",
      "proxy.ts",
      "scripts/example-gate.mjs",
    ])
      expect(login?.reason).toContain(trigger);
    expect(login?.reason).toMatch(/^SKIPPED: none of the 2 files /);
  });

  it("a run names the paths that triggered it, at most three", () => {
    const one = planE2e({ base: BASE, paths: ["lib/emulator/login.ts"] });
    const five = planE2e({
      base: BASE,
      paths: [
        "lib/emulator/a.ts",
        "lib/emulator/b.ts",
        "lib/emulator/c.ts",
        "lib/emulator/d.ts",
        "lib/emulator/e.ts",
      ],
    });

    expect(one[1]?.reason).toBe(
      `runs: ${BASE}...HEAD changes lib/emulator/login.ts.`,
    );
    expect(five[1]?.reason).toBe(
      `runs: ${BASE}...HEAD changes lib/emulator/a.ts, lib/emulator/b.ts, lib/emulator/c.ts and 2 more.`,
    );
  });

  it("an unknown change set runs every suite and says why, never skips", () => {
    const plan = planE2e({ unknown: "no base ref was given" });

    expect(plan.map((p) => [p.dir, p.run])).toEqual([
      [CHECKOUT, true],
      [LOGIN, true],
    ]);
    expect(plan[0]?.reason).toBe(
      "runs: no base ref was given, so every example's suite runs.",
    );
  });
});

describe("example-gate list: every example is checked, or the gate refuses", () => {
  const listed = EXAMPLES.map((e) => e.dir);

  it("agrees with this checkout's examples/ directory", () => {
    const root = resolve(__dirname, "../..");
    const present = readdirSync(join(root, "examples"), {
      withFileTypes: true,
    })
      .filter(
        (d) =>
          d.isDirectory() &&
          existsSync(join(root, "examples", d.name, "package.json")),
      )
      .map((d) => `examples/${d.name}`);

    expect(present.length).toBeGreaterThan(0);
    expect(exampleListProblems(present)).toEqual([]);
  });

  it("every example's own directory triggers its suite", () => {
    for (const { dir, e2eTriggers } of EXAMPLES)
      expect(e2eTriggers).toContain(`${dir}/`);
  });

  it("refuses an example directory the list does not name, saying where to add it", () => {
    const problems = exampleListProblems([...listed, "examples/nextjs-new"]);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("examples/nextjs-new");
    expect(problems[0]).toContain("EXAMPLES in scripts/example-gate.mjs");
  });

  it("refuses a listed example whose directory is gone", () => {
    const problems = exampleListProblems([CHECKOUT]);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`lists ${LOGIN}, which has no package.json`);
  });

  it("refuses both ways at once, and nothing for an empty list against an empty tree", () => {
    expect(exampleListProblems(["examples/other"], [{ dir: LOGIN }])).toEqual([
      expect.stringContaining("examples/other has a package.json"),
      expect.stringContaining(`lists ${LOGIN}`),
    ]);
    expect(exampleListProblems([], [])).toEqual([]);
  });
});

describe("example-gate lock: one Playwright run at a time, as safe-e2e.sh takes it", () => {
  const scratch = mkdtempSync(join(tmpdir(), "paypal-emulator-example-gate-"));
  let n = 0;
  const lockPath = () => join(scratch, `lock-${n++}`);
  const quiet = { log: () => {} };
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  /** A pid that was running a moment ago and is not now. */
  const deadPid = () => {
    const done = spawnSync(process.execPath, ["-e", ""]);
    return done.pid;
  };

  it("takes a free lock, writes its pid, and releases it", async () => {
    const lock = lockPath();

    expect(await acquireLock(lock, quiet)).toEqual({ ok: true });
    expect(readFileSync(join(lock, "pid"), "utf8").trim()).toBe(
      String(process.pid),
    );
    releaseLock(lock);
    expect(existsSync(lock)).toBe(false);
  });

  it("clears a lock whose owner is dead, and takes it", async () => {
    const lock = lockPath();
    const lines: string[] = [];
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), `${deadPid()}\n`);

    expect(
      await acquireLock(lock, { log: (line) => lines.push(line) }),
    ).toEqual({ ok: true });
    expect(lines.join("\n")).toContain("clearing a stale lock left by pid");
    releaseLock(lock);
  });

  it("waits for a live owner, then gives up naming it, and leaves its lock alone", async () => {
    const lock = lockPath();
    mkdirSync(lock);
    // The test runner's parent: alive for the whole test, and not this pid.
    writeFileSync(join(lock, "pid"), `${process.ppid}\n`);

    const result = await acquireLock(lock, {
      ...quiet,
      waitSeconds: 0.2,
      pollMs: 20,
    });

    expect(result).toEqual({ ok: false, holder: String(process.ppid) });
    releaseLock(lock);
    expect(readFileSync(join(lock, "pid"), "utf8").trim()).toBe(
      String(process.ppid),
    );
  });

  it("clears an ownerless lock older than 30 seconds, and waits on a fresh one", async () => {
    const old = lockPath();
    mkdirSync(old);
    const minuteAgo = new Date(Date.now() - 60_000);
    utimesSync(old, minuteAgo, minuteAgo);
    const fresh = lockPath();
    mkdirSync(fresh);

    expect(await acquireLock(old, quiet)).toEqual({ ok: true });
    expect(
      await acquireLock(fresh, { ...quiet, waitSeconds: 0.1, pollMs: 20 }),
    ).toEqual({ ok: false, holder: "" });
    releaseLock(old);
  });
});
