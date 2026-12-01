/**
 * Tests for scripts/example-gate.mjs, which runs the example apps' checks in
 * `.husky/pre-push` (#1288).
 *
 * The contract is the decision: which changed paths run which example's
 * Playwright suite, what git reports as changed (renames, a base it cannot
 * read), that an unknown change set runs every suite rather than none, and
 * that an example directory the list does not name is refused rather than
 * silently never checked. Also the lock, because it is what keeps a gate run
 * and a guarded agent run from starting servers side by side. What the
 * suites themselves prove is theirs; what the hook does with the script's
 * exit code is tests/unit/pre-push-hook.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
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
import { dirname, join, resolve } from "node:path";
import {
  EXAMPLES,
  acquireLock,
  changedPaths,
  descendantGroups,
  exampleListProblems,
  planE2e,
  releaseLock,
} from "../../scripts/example-gate.mjs";
import { gitSandboxEnv, initSandboxRepo } from "../support/git-sandbox";

const ROOT = resolve(__dirname, "../..");
const CHECKOUT = "examples/nextjs-checkout";
const LOGIN = "examples/nextjs-login";
const SUBSCRIPTIONS = "examples/nextjs-subscriptions";
const BASE = "origin/main";

/** The examples whose suite the plan runs for `paths`. */
const selected = (paths: string[]) =>
  planE2e({ base: BASE, paths })
    .filter((p) => p.run)
    .map((p) => p.dir);

describe("example-gate e2e triggers: which paths select which example", () => {
  it.each([
    ["the consent page", "app/connect/page.tsx"],
    ["the consent Server Action", "app/actions/login.ts"],
    ["the consent form", "components/login/consent-form.tsx"],
    ["the log redaction", "lib/redact.ts"],
    ["the example's own source", "examples/nextjs-login/src/lib/auth.ts"],
    ["the example's lockfile", "examples/nextjs-login/package-lock.json"],
  ])("%s (%s) runs nextjs-login's suite and not the checkout's", (_n, path) => {
    expect(selected([path])).toEqual([LOGIN]);
  });

  it.each([
    ["the provider", "lib/emulator/login.ts"],
    ["the oauth handler", "lib/emulator/handlers/oauth.ts"],
    ["the identity handler", "lib/emulator/handlers/identity.ts"],
    ["the route the token call reaches", "app/api/paypal/[...path]/route.ts"],
    ["the proxy in front of every request", "proxy.ts"],
    [
      "the local and offline gate both flows' Actions call",
      "app/actions/result.ts",
    ],
    ["the Host gate every route they call checks", "lib/request-origin.ts"],
    ["the offline check both flows read", "lib/env.ts"],
  ])("%s (%s) runs both suites that run the real emulator", (_n, path) => {
    expect(selected([path])).toEqual([CHECKOUT, LOGIN]);
  });

  it("a change inside the checkout demo runs its suite and not the login example's", () => {
    expect(selected(["examples/nextjs-checkout/src/app/page.tsx"])).toEqual([
      CHECKOUT,
    ]);
  });

  it.each([
    ["the test helper that starts its emulator", "packages/test/index.mjs"],
    ["the approval page it drives", "components/approval/approve-buttons.tsx"],
    ["the control route it waits on", "app/api/paypal-emulator/ready/route.ts"],
  ])(
    "%s (%s) runs the checkout demo's suite, which runs the real emulator",
    (_n, path) => {
      expect(selected([path])).toEqual([CHECKOUT]);
    },
  );

  it("an emulator handler runs both suites that run the real emulator", () => {
    expect(selected(["lib/emulator/handlers/orders.ts"])).toEqual([
      CHECKOUT,
      LOGIN,
    ]);
  });

  it("a change inside the subscriptions example runs its suite and no other", () => {
    // Its suite drives a stub too, so the emulator's subscriptions handler
    // is not a trigger.
    expect(
      selected(["examples/nextjs-subscriptions/src/app/actions.ts"]),
    ).toEqual([SUBSCRIPTIONS]);
    expect(selected(["lib/emulator/handlers/subscriptions.ts"])).not.toContain(
      SUBSCRIPTIONS,
    );
  });

  it("a change to the gate script runs every example's suite", () => {
    expect(selected(["scripts/example-gate.mjs"])).toEqual([
      CHECKOUT,
      LOGIN,
      SUBSCRIPTIONS,
    ]);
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

  it("a branch with no changes skips every suite, saying so", () => {
    const plan = planE2e({ base: BASE, paths: [] });

    expect(plan.map((p) => p.run)).toEqual([false, false, false]);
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
      `SKIPPED: none of the 2 files ${BASE}...HEAD changes is under its triggers (examples/nextjs-checkout/, packages/test/, lib/emulator/, app/approve/, components/approval/, app/actions/approval.ts, app/api/paypal/, app/api/mock/, app/api/paypal-emulator/, lib/forward.ts, proxy.ts, app/actions/result.ts, lib/request-origin.ts, lib/env.ts, scripts/example-gate.mjs).`,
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
      [SUBSCRIPTIONS, true],
    ]);
    expect(plan[0]?.reason).toBe(
      "runs: no base ref was given, so every example's suite runs.",
    );
  });
});

/**
 * The git half of the decision, against a real throwaway repository:
 *
 *   base:      lib/emulator/login.ts, README.md
 *   moved:     base + `git mv lib/emulator/login.ts docs/login.ts`
 *   base (+1): app/connect/page.tsx, added after `moved` branched
 *   unrelated: an orphan branch, so `unrelated...moved` has no merge base
 */
describe("example-gate changed paths: what git reports for base...HEAD", () => {
  const repo = mkdtempSync(join(tmpdir(), "paypal-emulator-example-gate-git-"));
  const env = gitSandboxEnv();
  const git = (...args: string[]) => {
    const run = spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
    if (run.status !== 0)
      throw new Error(`git ${args.join(" ")} failed: ${run.stderr}`);
  };
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };

  beforeAll(() => {
    initSandboxRepo(repo, env, "base");
    write("lib/emulator/login.ts", "export const provider = 1;\n");
    write("README.md", "readme\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "base");
    git("checkout", "--quiet", "-b", "moved");
    mkdirSync(join(repo, "docs"));
    git("mv", "lib/emulator/login.ts", "docs/login.ts");
    git("commit", "--quiet", "-m", "move the provider out of lib/emulator");
    git("checkout", "--quiet", "base");
    write("app/connect/page.tsx", "export default 1;\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "a change on the base after the branch");
    git("checkout", "--quiet", "--orphan", "unrelated");
    git("rm", "-r", "--quiet", "--cached", ".");
    git("clean", "-fdq");
    write("other.txt", "other\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "unrelated history");
    git("checkout", "--quiet", "moved");
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it("lists a file moved out of a trigger under its old path too, so the move triggers", () => {
    const changed = changedPaths("base", repo);

    expect(changed).toEqual({
      base: "base",
      paths: ["docs/login.ts", "lib/emulator/login.ts"],
    });
    expect(
      planE2e(changed)
        .filter((p) => p.run)
        .map((p) => p.dir),
    ).toEqual([CHECKOUT, LOGIN]);
  });

  it("counts only what the branch changed since it left the base, not the base's later commits", () => {
    const changed = changedPaths("base", repo);

    expect("paths" in changed && changed.paths).not.toContain(
      "app/connect/page.tsx",
    );
  });

  it("answers unknown, not an empty list, for a base that is not a commit here", () => {
    expect(changedPaths("origin/missing", repo)).toEqual({
      unknown: "origin/missing does not resolve to a commit here",
    });
  });

  it("answers unknown, not an empty list, when git refuses the diff (no merge base)", () => {
    const changed = changedPaths("unrelated", repo);

    expect(changed).toEqual({
      unknown: expect.stringMatching(
        /^`git diff unrelated\.\.\.HEAD` failed: .*no merge base/,
      ),
    });
    expect(planE2e(changed).every((p) => p.run)).toBe(true);
  });

  it("answers unknown when no base is given", () => {
    expect(changedPaths(undefined, repo)).toEqual({
      unknown: "no base ref was given",
    });
  });
});

describe("example-gate list: every example is checked, or the gate refuses", () => {
  const listed = EXAMPLES.map((e) => e.dir);

  it("agrees with this checkout's examples/ directory", () => {
    const present = readdirSync(join(ROOT, "examples"), {
      withFileTypes: true,
    })
      .filter(
        (d) =>
          d.isDirectory() &&
          existsSync(join(ROOT, "examples", d.name, "package.json")),
      )
      .map((d) => `examples/${d.name}`);

    expect(present.length).toBeGreaterThan(0);
    expect(exampleListProblems(present)).toEqual([]);
  });

  // The root tools must leave every example to its own config: without these
  // excludes, steps 1, 3 and 4 run the root's prettier, eslint and tsc over
  // the example and fail with output from inside it that names nothing.
  it.each([
    ["tsconfig.json", (dir: string) => `"${dir}"`],
    ["eslint.config.mjs", (dir: string) => `"${dir}/**"`],
    [".prettierignore", (dir: string) => `\n${dir}/\n`],
  ])("%s excludes every example in EXAMPLES", (file, entry) => {
    const text = readFileSync(join(ROOT, file), "utf8");
    for (const { dir } of EXAMPLES)
      expect(
        text.includes(entry(dir)),
        `${file} does not exclude ${dir}: add ${entry(dir).trim()} beside the other examples there`,
      ).toBe(true);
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
    const problems = exampleListProblems([CHECKOUT, SUBSCRIPTIONS]);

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

    expect(await acquireLock(lock, quiet)).toEqual({
      ok: true,
      inherited: false,
    });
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
    ).toEqual({ ok: true, inherited: false });
    expect(lines.join("\n")).toContain("clearing a stale lock left by pid");
    releaseLock(lock);
  });

  it("waits for a live owner, then gives up naming it, and leaves its lock alone", async () => {
    const lock = lockPath();
    mkdirSync(lock);
    // Alive until killed (it reads a stdin nobody closes), and not this
    // process or an ancestor of it.
    const other = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
    const holder = String(other.pid);
    writeFileSync(join(lock, "pid"), `${holder}\n`);

    try {
      const result = await acquireLock(lock, {
        ...quiet,
        waitSeconds: 0.2,
        pollMs: 20,
      });

      expect(result).toEqual({ ok: false, holder });
      releaseLock(lock);
      expect(readFileSync(join(lock, "pid"), "utf8").trim()).toBe(holder);
    } finally {
      other.kill();
    }
  });

  it("runs under a lock an ancestor holds, and leaves it to that ancestor", async () => {
    // What gated-push.sh does: take the lock, then `git push`, whose hook
    // runs this script. Waiting on it would wait on itself for an hour.
    const lock = lockPath();
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), `${process.ppid}\n`);

    expect(
      await acquireLock(lock, { ...quiet, waitSeconds: 0.2, pollMs: 20 }),
    ).toEqual({ ok: true, inherited: true });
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

    expect(await acquireLock(old, quiet)).toEqual({
      ok: true,
      inherited: false,
    });
    expect(
      await acquireLock(fresh, { ...quiet, waitSeconds: 0.1, pollMs: 20 }),
    ).toEqual({ ok: false, holder: "" });
    releaseLock(old);
  });
});

/**
 * What an interrupted suite is stopped by. Playwright starts each webServer
 * in a process group of its own, so the stop has to find every group under
 * the suite, not only the suite's: a detached child that starts a detached
 * grandchild is that shape in two processes.
 */
describe("example-gate stop: every process group under the suite, never this one", () => {
  /** Groups this spec started, killed after each case whether it passed or not. */
  const started: number[] = [];
  afterEach(() => {
    for (const group of started.splice(0)) {
      try {
        process.kill(-group, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  });

  it("returns the suite's group and a server's group below it, and not the caller's", async () => {
    // The child leads its own group and starts a grandchild that leads
    // another, then prints the grandchild's pid. Both stay alive reading a
    // stdin nobody closes.
    const child = spawn(
      process.execPath,
      [
        "-e",
        [
          'const { spawn } = require("node:child_process");',
          'const g = spawn(process.execPath, ["-e", "process.stdin.resume()"], { detached: true, stdio: ["pipe", "ignore", "ignore"] });',
          'process.stdout.write(g.pid + "\\n");',
          "process.stdin.resume();",
        ].join("\n"),
      ],
      { detached: true, stdio: ["pipe", "pipe", "ignore"] },
    );
    const childPid = child.pid;
    if (childPid === undefined) throw new Error("the child did not start");
    started.push(childPid);
    const printed = Promise.withResolvers<number>();
    child.stdout?.once("data", (chunk: Buffer) =>
      printed.resolve(Number(chunk.toString().trim())),
    );
    child.once("exit", () =>
      printed.reject(new Error("the child exited early")),
    );
    const grandchild = await printed.promise;
    started.push(grandchild);
    const ownGroup = Number(
      spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)], {
        encoding: "utf8",
      }).stdout.trim(),
    );

    const groups = descendantGroups(childPid);

    expect([...groups].sort()).toEqual([childPid, grandchild].sort());
    expect(groups).not.toContain(ownGroup);
  });

  it("returns nothing for a pid that is not running", () => {
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;

    expect(descendantGroups(gone)).toEqual([]);
  });
});
