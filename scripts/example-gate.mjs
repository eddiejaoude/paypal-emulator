#!/usr/bin/env node
/**
 * example-gate — the example apps' own checks, run by the pre-push gate
 * (#1288).
 *
 *   npm run examples:check                 every example's static checks
 *   npm run examples:e2e -- origin/main    each example's Playwright suite,
 *                                          when the branch touches what that
 *                                          suite depends on
 *
 * Why it exists. The packages under examples/ are what a developer copies,
 * and each is its own npm project with its own lockfile, lint, typecheck,
 * unit tests and Playwright suite. Their workflows
 * (.github/workflows/nextjs-checkout.yml, nextjs-login.yml) are `if: false`
 * while the repository has no Actions allowance, and `.husky/pre-push` ran
 * nothing of theirs but `audit:prod`. So a change to the Log in with PayPal
 * provider (lib/emulator/login.ts, app/connect/page.tsx, the oauth and
 * identity handlers) could pass the gate and still break the sign-in flow
 * nextjs-login documents.
 *
 * EXAMPLES below is the one list. scripts/audit-gate.mjs reads it too, and a
 * new example joins both gates by being added here. Both modes refuse while
 * a directory under examples/ with a package.json is missing from it, or it
 * names one that does not exist: an example that is silently never checked
 * is the gap this file closes.
 *
 * `check` runs format:check, lint, typecheck and test:unit for every
 * example, on every push: about ten seconds for the two of them. test:unit
 * gets `--allowOnly=false` for the reason the root suite does (gate step 6):
 * Vitest allows `it.only` whenever $CI is unset. Every check of every example
 * runs even after one fails, so one run lists everything there is to fix,
 * which is audit-gate.mjs's convention.
 *
 * `e2e` runs an example's Playwright suite only when the branch changes a
 * path in that example's `e2eTriggers`, because the suites build and start
 * real servers and take minutes. "Changes" is `git diff <base>...HEAD`: the
 * same three-dot range coverage-gate.mjs measures, so everything the branch
 * has changed since it left the base, not just this push's commits. A second
 * push that only touches a README must not forget that the first one changed
 * the provider. `--no-renames` lists a moved file under its old path too, so
 * a file moved out of a trigger path still triggers. With no base argument,
 * or a base git cannot resolve, every example's suite runs and the output
 * says why: not knowing what changed is never a reason to skip. Every
 * skipped suite is named, with the triggers nothing matched.
 *
 * Playwright on a developer machine. The house rules run local Playwright
 * through a guarded runner (safe-e2e.sh) that lives outside this repository,
 * so this gate cannot call it. It reproduces the two guarantees that matter
 * here instead:
 *
 *   * One run at a time: it takes the same machine-wide lock directory,
 *     /tmp/playwright-e2e.lock, with the same protocol (mkdir, a `pid` file,
 *     a lock whose pid is dead is cleared, as is one with no pid after 30s),
 *     so a gate run and a guarded run queue behind each other instead of
 *     starting servers side by side. It waits up to an hour, saying so once a
 *     minute, and then fails naming the pid that holds it.
 *   * A fresh build: the example's `.next` and `.next-test` are deleted
 *     before its suite runs, and the suite's own `pretest:e2e` builds it
 *     again. The emulator nextjs-login signs in against is built by its
 *     webServer with `next build` from the repository root, the same build
 *     gate step 8 runs.
 *
 * Not reproduced: the guarded runner's watchdog (process count, free memory,
 * twenty minutes). It exists for `next dev`'s build worker restarting itself
 * thousands of times over a stale cache, and both suites here start
 * production servers with `next start`, never `next dev`.
 *
 * Dependencies. An example's checks need its node_modules, and the gate
 * cannot trust whatever is there: `npm ci` runs in an example whose
 * node_modules was not installed by this script from the package-lock.json
 * now committed (a sha256 stamp inside node_modules, which `npm ci` itself
 * wipes). The first push after a clone, or after a lockfile change, pays for
 * one install; every other push pays nothing.
 *
 * Exit codes: 0 every check ran and passed (or every suite was skipped, each
 * named); 1 a check failed, an install failed, the example list disagrees
 * with examples/, or the lock could not be had; 2 an unknown mode.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scrubGitEnv } from "./git-env.mjs";

/**
 * Every example app, with the paths whose change runs its Playwright suite.
 * A trigger ending in `/` is a directory and matches everything under it;
 * any other trigger is one file. Each example's own directory is always a
 * trigger. Keep each `workflow` running the same scripts as CHECKS and
 * E2E_SCRIPT: tests/unit/pre-push-hook.test.ts holds the two equal, so
 * turning a workflow back on changes nothing about what runs.
 */
export const EXAMPLES = [
  {
    dir: "examples/nextjs-checkout",
    workflow: ".github/workflows/nextjs-checkout.yml",
    // Its suite drives a stub (tests/support/paypal-emulator-stub.mjs), not
    // the emulator, so nothing outside the example can break it.
    e2eTriggers: ["examples/nextjs-checkout/"],
  },
  {
    dir: "examples/nextjs-login",
    workflow: ".github/workflows/nextjs-login.yml",
    // Its suite signs in against the real emulator, built from this
    // checkout. The provider is lib/emulator/ (login.ts, handlers/oauth.ts,
    // handlers/identity.ts), the consent page app/connect/ with its form in
    // components/login/ and its Server Action app/actions/login.ts, and the
    // redaction the consent flow's logs go through, lib/redact.ts. The
    // example's token and user-info calls reach the emulator through
    // app/api/paypal/[...path]/route.ts (src/lib/paypal-login.ts), and
    // proxy.ts runs in front of every one of those requests.
    e2eTriggers: [
      "examples/nextjs-login/",
      "lib/emulator/",
      "app/connect/",
      "app/actions/login.ts",
      "components/login/",
      "lib/redact.ts",
      "app/api/paypal/",
      "proxy.ts",
    ],
  },
];

/**
 * Triggers for every example: this file decides what runs, so a change to it
 * proves itself on every suite.
 */
export const SHARED_TRIGGERS = ["scripts/example-gate.mjs"];

/** The static checks, in order, as npm scripts plus the arguments the gate adds. */
export const CHECKS = [
  { script: "format:check", args: [] },
  { script: "lint", args: [] },
  { script: "typecheck", args: [] },
  { script: "test:unit", args: ["--allowOnly=false"] },
];

/**
 * The Playwright suite. `--forbid-only` for the reason gate step 5 exists:
 * Playwright's `forbidOnly` is off whenever $CI is unset.
 */
export const E2E_SCRIPT = { script: "test:e2e", args: ["--forbid-only"] };

/** The guarded runner's lock directory, shared so the two queue together. */
export const LOCK_DIR = "/tmp/playwright-e2e.lock";

/** Written inside node_modules after an install, so `npm ci` clears it. */
const INSTALL_STAMP = ".example-gate-lockfile.sha256";

/**
 * What is wrong with the example list against what is on disk: a directory
 * under examples/ with a package.json that EXAMPLES does not name, or an
 * entry naming a directory that is not there. Empty when they agree.
 *
 * @param {string[]} presentDirs  `examples/<name>` for each directory there
 *   that holds a package.json
 * @param {{ dir: string }[]} [examples]
 * @returns {string[]}
 */
export function exampleListProblems(presentDirs, examples = EXAMPLES) {
  const listed = new Set(examples.map((e) => e.dir));
  const present = new Set(presentDirs);
  return [
    ...presentDirs
      .filter((dir) => !listed.has(dir))
      .map(
        (dir) =>
          `${dir} has a package.json but is not in EXAMPLES in scripts/example-gate.mjs, so none of its checks would run. Add it there with its e2e triggers.`,
      ),
    ...examples
      .filter((e) => !present.has(e.dir))
      .map(
        (e) =>
          `EXAMPLES in scripts/example-gate.mjs lists ${e.dir}, which has no package.json. Remove the entry, or restore the example.`,
      ),
  ];
}

/** `examples/<name>` for every directory under examples/ with a package.json. */
function presentExampleDirs(root) {
  const base = join(root, "examples");
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        existsSync(join(base, entry.name, "package.json")),
    )
    .map((entry) => `examples/${entry.name}`)
    .sort();
}

/** Does `path` (repository-relative, forward slashes) fall under `trigger`? */
const matches = (trigger, path) =>
  trigger.endsWith("/") ? path.startsWith(trigger) : path === trigger;

/**
 * The e2e decision for each example.
 *
 * `changed` is what the branch changes against its base, or why that could
 * not be read; an unknown change set runs every suite. A path under a
 * directory of examples/ that EXAMPLES does not list selects nothing: that
 * example is refused by exampleListProblems before any decision is made.
 *
 * @param {{ base: string, paths: string[] } | { unknown: string }} changed
 * @param {{ dir: string, e2eTriggers: string[] }[]} [examples]
 * @returns {{ dir: string, run: boolean, reason: string }[]}
 */
export function planE2e(changed, examples = EXAMPLES) {
  return examples.map(({ dir, e2eTriggers }) => {
    if ("unknown" in changed)
      return {
        dir,
        run: true,
        reason: `runs: ${changed.unknown}, so every example's suite runs.`,
      };
    const triggers = [...e2eTriggers, ...SHARED_TRIGGERS];
    const hits = changed.paths.filter((path) =>
      triggers.some((trigger) => matches(trigger, path)),
    );
    if (hits.length > 0) {
      const shown = hits.slice(0, 3).join(", ");
      const more = hits.length > 3 ? ` and ${hits.length - 3} more` : "";
      return {
        dir,
        run: true,
        reason: `runs: ${changed.base}...HEAD changes ${shown}${more}.`,
      };
    }
    const files = `${changed.paths.length} file${changed.paths.length === 1 ? "" : "s"}`;
    return {
      dir,
      run: false,
      reason: `SKIPPED: none of the ${files} ${changed.base}...HEAD changes is under its triggers (${triggers.join(", ")}).`,
    };
  });
}

/**
 * The files `base...HEAD` changes, or why that cannot be answered.
 *
 * @param {string | undefined} base
 * @returns {{ base: string, paths: string[] } | { unknown: string }}
 */
function changedPaths(base) {
  if (!base) return { unknown: "no base ref was given" };
  const git = (args) =>
    spawnSync("git", args, { encoding: "utf8", env: scrubGitEnv() });
  if (git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`]).status)
    return { unknown: `${base} does not resolve to a commit here` };
  const diff = git([
    "diff",
    "--name-only",
    "--no-renames",
    "--no-ext-diff",
    "-z",
    `${base}...HEAD`,
  ]);
  if (diff.status !== 0)
    return {
      unknown: `\`git diff ${base}...HEAD\` failed: ${diff.stderr.trim()}`,
    };
  return { base, paths: diff.stdout.split("\0").filter(Boolean) };
}

/**
 * The command running now, so a signal handler can stop it.
 *
 * @type {import("node:child_process").ChildProcess | null}
 */
let child = null;

/**
 * Run one command with the terminal attached; resolves to its exit code.
 * Asynchronous so a signal handler can still run while it is going.
 */
function runCommand(command, args, cwd) {
  return new Promise((done) => {
    child = spawn(command, args, { cwd, stdio: "inherit" });
    child.on("error", (error) => {
      console.error(`  ✗ ${command} could not start: ${error.message}`);
      done(1);
    });
    child.on("exit", (code, signal) => {
      child = null;
      done(code ?? (signal ? 1 : 0));
    });
  });
}

/**
 * `npm ci` in `dir` unless this script already installed it from the
 * package-lock.json now there. Resolves to true when node_modules is usable.
 */
async function ensureInstalled(dir) {
  const cwd = resolve(dir);
  const lockfile = join(cwd, "package-lock.json");
  if (!existsSync(lockfile)) {
    console.error(
      `  ✗ ${dir} has no package-lock.json, so its dependencies cannot be installed the way CI installs them. Restore the committed lockfile.`,
    );
    return false;
  }
  const digest = createHash("sha256")
    .update(readFileSync(lockfile))
    .digest("hex");
  const stamp = join(cwd, "node_modules", INSTALL_STAMP);
  if (existsSync(stamp) && readFileSync(stamp, "utf8").trim() === digest) {
    console.log(
      `  -> node_modules was installed from this package-lock.json: no install needed`,
    );
    return true;
  }
  console.log(
    `  -> npm ci (node_modules is missing, or was not installed from this package-lock.json)`,
  );
  if ((await runCommand("npm", ["ci", "--no-audit", "--no-fund"], cwd)) !== 0) {
    console.error(
      `  ✗ npm ci failed in ${dir} (output above). Fix the install, then push again.`,
    );
    return false;
  }
  writeFileSync(stamp, `${digest}\n`);
  return true;
}

/** Run one npm script in an example; true when it exits 0. */
async function runScript(dir, { script, args }) {
  const argv = ["run", script, ...(args.length ? ["--", ...args] : [])];
  console.log(`  -> npm ${argv.join(" ")}`);
  return (await runCommand("npm", argv, resolve(dir))) === 0;
}

const sleep = (ms) => new Promise((wake) => setTimeout(wake, ms));

/** Is `pid` a running process? EPERM means it is, and belongs to someone else. */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
  }
}

/**
 * Take the machine-wide Playwright lock, with safe-e2e.sh's protocol: the
 * lock is a directory made with mkdir, its owner's pid in `pid` inside it.
 * A lock whose pid is not running is cleared, and so is one with no pid that
 * is older than 30 seconds (an owner killed between the mkdir and the write).
 *
 * @param {string} lockDir
 * @param {{ waitSeconds?: number, pollMs?: number, log?: (line: string) => void }} [options]
 * @returns {Promise<{ ok: true } | { ok: false, holder: string }>}
 */
export async function acquireLock(
  lockDir,
  { waitSeconds = 3600, pollMs = 5000, log = console.log } = {},
) {
  const started = Date.now();
  let lastNotice = -Infinity;
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), `${process.pid}\n`);
      return { ok: true };
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EEXIST")
        throw error;
    }
    const pidFile = join(lockDir, "pid");
    const owner = existsSync(pidFile)
      ? readFileSync(pidFile, "utf8").trim()
      : "";
    if (owner && !alive(Number(owner))) {
      log(`  -> clearing a stale lock left by pid ${owner}`);
      rmSync(lockDir, { recursive: true, force: true });
      continue;
    }
    if (!owner && Date.now() - statSync(lockDir).mtimeMs > 30_000) {
      log(`  -> clearing a stale lock with no owner`);
      rmSync(lockDir, { recursive: true, force: true });
      continue;
    }
    const waited = Date.now() - started;
    if (waited >= waitSeconds * 1000) return { ok: false, holder: owner };
    if (waited - lastNotice >= 60_000) {
      log(
        `  -> waiting for another Playwright run (pid ${owner || "unknown"}) to release ${lockDir}`,
      );
      lastNotice = waited;
    }
    await sleep(pollMs);
  }
}

/** Release the lock, only if this process holds it. */
export function releaseLock(lockDir) {
  const pidFile = join(lockDir, "pid");
  if (
    existsSync(pidFile) &&
    readFileSync(pidFile, "utf8").trim() === String(process.pid)
  )
    rmSync(lockDir, { recursive: true, force: true });
}

/** Refuse when EXAMPLES and examples/ disagree; true when they agree. */
function listAgrees(root) {
  const problems = exampleListProblems(presentExampleDirs(root));
  for (const problem of problems) console.error(`✗ ${problem}`);
  return problems.length === 0;
}

async function check(root) {
  if (!listAgrees(root)) return 1;
  const failed = [];
  for (const { dir } of EXAMPLES) {
    console.log(`\n${dir}: static checks`);
    if (!(await ensureInstalled(dir))) {
      failed.push(`${dir}: npm ci`);
      continue;
    }
    for (const step of CHECKS)
      if (!(await runScript(dir, step)))
        failed.push(`${dir}: npm run ${step.script}`);
  }
  console.log("");
  if (failed.length > 0) {
    console.error(`✗ Example checks failed:`);
    for (const line of failed) console.error(`    ${line}`);
    console.error(
      `  Each one reproduces with that command inside its example directory. Fix it there, then push again.`,
    );
    return 1;
  }
  console.log(
    `✓ Static checks passed for ${EXAMPLES.map((e) => e.dir).join(", ")}.`,
  );
  return 0;
}

async function e2e(root, base) {
  if (!listAgrees(root)) return 1;
  const plan = planE2e(changedPaths(base));
  console.log("");
  for (const { dir, reason } of plan) console.log(`${dir}: e2e ${reason}`);
  const toRun = plan.filter((p) => p.run);
  if (toRun.length === 0) {
    console.log(
      `\n✓ No example's e2e suite runs for this branch: each one is named above with the triggers nothing matched.`,
    );
    return 0;
  }

  console.log(`\n  -> taking the machine-wide Playwright lock ${LOCK_DIR}`);
  const lock = await acquireLock(LOCK_DIR);
  if (!lock.ok) {
    console.error(
      `✗ Gave up after an hour waiting for ${LOCK_DIR}, held by pid ${lock.holder || "unknown"}. Let that Playwright run finish, then push again.`,
    );
    return 1;
  }
  const release = () => releaseLock(LOCK_DIR);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, () => {
      child?.kill("SIGTERM");
      release();
      process.exit(signal === "SIGINT" ? 130 : 143);
    });

  const failed = [];
  try {
    for (const { dir } of toRun) {
      console.log(`\n${dir}: e2e`);
      for (const build of [".next", ".next-test"]) {
        console.log(`  -> rm -rf ${dir}/${build} (a fresh build every run)`);
        rmSync(join(root, dir, build), { recursive: true, force: true });
      }
      if (!(await ensureInstalled(dir))) {
        failed.push(`${dir}: npm ci`);
        continue;
      }
      if (!(await runScript(dir, E2E_SCRIPT)))
        failed.push(`${dir}: npm run ${E2E_SCRIPT.script}`);
    }
  } finally {
    release();
  }

  console.log("");
  if (failed.length > 0) {
    console.error(`✗ Example e2e failed:`);
    for (const line of failed) console.error(`    ${line}`);
    console.error(
      `  Each one reproduces with \`npm run test:e2e\` inside its example directory; its playwright-report/ has the trace. Fix it, then push again.`,
    );
    return 1;
  }
  console.log(`✓ e2e passed for ${toRun.map((p) => p.dir).join(", ")}.`);
  return 0;
}

async function main() {
  const [mode, base] = process.argv.slice(2);
  const root = process.cwd();
  if (mode === "check") process.exit(await check(root));
  if (mode === "e2e") process.exit(await e2e(root, base));
  console.error(
    "usage: node scripts/example-gate.mjs check | e2e [<base ref>]",
  );
  process.exit(2);
}

// Importable for tests; only runs when run as the script.
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}
