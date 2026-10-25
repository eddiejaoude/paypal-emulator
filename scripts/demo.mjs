#!/usr/bin/env node
/**
 * demo: PayPal Emulator and the bundled checkout demo, started together (#1030).
 *
 *   npm run demo
 *
 * Runs what README "Run the independent Next.js checkout demo" lists for two
 * terminals, in one:
 *
 *   1. `npm ci` in examples/nextjs-checkout, only when its node_modules is
 *      missing, so a second run starts at once.
 *   2. PayPal Emulator's `npm run dev`, with PAYPAL_EMULATOR_OFFLINE=1 and PAYPAL_EMULATOR_FORWARD_URL
 *      aimed at the storefront's webhook handler.
 *   3. The storefront's `npm run dev`, in its own directory.
 *
 * Each child's output is prefixed with its name. Both URLs print once, when
 * both servers answer. Ctrl+C stops both, and a second Ctrl+C kills them at
 * once instead of waiting out the grace period; either one exiting stops the
 * other too, and then the exit code is that child's, so a port already in use
 * ends the run non-zero with the child's own error above it.
 *
 * PAYPAL_EMULATOR_OFFLINE=1 is pinned on purpose (the decision on #1030): the command
 * promises the offline loop README, the docs page and e2e/docs.spec.ts
 * already describe, and pinning makes that independent of whatever sandbox
 * profiles the developer has stored. With it, the first-run wizard never
 * blocks the dashboard (firstRunUnanswered, lib/state-store.ts) and orders are
 * approved on PayPal Emulator's local buyer page.
 *
 * The demo stays an independent project (#320): this only runs its own npm
 * scripts in its own directory. Nothing is linked, imported or installed
 * across the boundary, and no process runner is added as a dependency:
 * node:child_process does the job, as it does in the other scripts here.
 *
 * Each child runs in its own process group, so stopping one stops the whole
 * tree under it: npm, the shell npm starts, `next dev` and the server worker
 * `next dev` forks. Signalling npm alone can leave that worker listening.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/**
 * Both ports are pinned by each project's own `dev` script (package.json and
 * examples/nextjs-checkout/package.json). The store's origin has a third
 * home, EXAMPLE_STORE_URL in lib/journey-model.ts, which the sidebar link and
 * its probe dial and which this script cannot import: the three move together.
 */
const PAYPAL_EMULATOR_ORIGIN = "http://127.0.0.1:2999";
const STORE_ORIGIN = "http://127.0.0.1:2998";
/** The handler path, not the site root: see DEMO.md "Before you present". */
const STORE_WEBHOOK_URL = `${STORE_ORIGIN}/api/webhooks/paypal`;

/** How long a child gets to exit after SIGTERM before its group is killed. */
const STOP_GRACE_MS = 5_000;
/** How often the two origins are dialled until both answer. */
const READY_POLL_MS = 500;
/** How long one readiness dial waits for an answer. */
const READY_PROBE_TIMEOUT_MS = 1_000;

const isWindows = process.platform === "win32";

/**
 * The two children, as {@link supervise} runs them.
 *
 * @param {string} root      repository root
 * @param {Record<string, string | undefined>} env  the environment `npm run demo` was given
 * @returns {ChildSpec[]}
 */
export function demoChildren(root, env) {
  return [
    {
      name: "paypal-emulator",
      command: "npm",
      args: ["run", "dev"],
      cwd: root,
      env: {
        ...env,
        PAYPAL_EMULATOR_OFFLINE: "1",
        PAYPAL_EMULATOR_FORWARD_URL: STORE_WEBHOOK_URL,
      },
    },
    {
      name: "store",
      command: "npm",
      args: ["run", "dev"],
      cwd: join(root, "examples", "nextjs-checkout"),
      env: { ...env },
    },
  ];
}

/**
 * @typedef {object} ChildSpec
 * @property {string} name     prefix for every output line
 * @property {string} command
 * @property {string[]} args
 * @property {string} cwd
 * @property {Record<string, string | undefined>} env
 */

/**
 * Signal a child and everything under it. On POSIX the child leads its own
 * process group (`detached`), so a negative pid reaches the whole group. On
 * Windows there are no groups and `taskkill /T` walks the tree instead.
 *
 * @param {import("node:child_process").ChildProcess} child
 * @param {NodeJS.Signals} signal
 */
function killTree(child, signal) {
  if (child.pid === undefined) return;
  if (isWindows) {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
    });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    // ESRCH: the group is already gone, which is the state being asked for.
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH"))
      throw error;
  }
}

/** Copy `stream` to `out` a line at a time, each line prefixed. */
function pipeLines(stream, out, prefix) {
  createInterface({ input: stream, crlfDelay: Infinity }).on("line", (line) =>
    out.write(`${prefix}${line}\n`),
  );
}

/**
 * Run `specs` side by side until one exits or `stop()` is called, then stop
 * the rest.
 *
 * Resolves, once every child's output has been printed, with the exit code
 * the run should end with: 0 after `stop()`, otherwise the code of the child
 * that exited first, and 1 when that code was 0 or a signal from outside: a
 * dev server that ends on its own has failed whatever its code says.
 *
 * `stop()` again while the children are still stopping (a second Ctrl+C)
 * kills every group left at once rather than waiting out `graceMs`.
 *
 * @param {ChildSpec[]} specs
 * @param {{ stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream, graceMs?: number }} [options]
 * @returns {{ done: Promise<number>, stop: () => void, pids: number[] }}
 */
export function supervise(specs, options = {}) {
  const {
    stdout = process.stdout,
    stderr = process.stderr,
    graceMs = STOP_GRACE_MS,
  } = options;
  const width = Math.max(...specs.map((spec) => spec.name.length));
  /** @type {Set<import("node:child_process").ChildProcess>} */
  const running = new Set();
  /** @type {number | null} */
  let exitCode = null;
  /** @type {NodeJS.Timeout | undefined} */
  let killTimer;
  /** @type {PromiseWithResolvers<number>} */
  const { promise: done, resolve: finish } = Promise.withResolvers();

  function settleIfIdle() {
    if (running.size > 0 || exitCode === null) return;
    clearTimeout(killTimer);
    finish(exitCode);
  }

  function stopAll(code) {
    if (exitCode !== null) return;
    exitCode = code;
    // Every child still holding its pipes, including one whose own process
    // has exited while something it started is still running.
    for (const child of running) killTree(child, "SIGTERM");
    if (running.size > 0) {
      killTimer = setTimeout(() => {
        for (const child of running) killTree(child, "SIGKILL");
      }, graceMs);
    }
    settleIfIdle();
  }

  /**
   * The child that ended the run by exiting, and how, for the last word.
   * @type {{ child: import("node:child_process").ChildProcess, how: string } | null}
   */
  let ended = null;

  const children = specs.map((spec) => {
    const prefix = `${spec.name.padEnd(width)} | `;
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: !isWindows,
      shell: isWindows,
    });
    running.add(child);
    if (child.stdout) pipeLines(child.stdout, stdout, prefix);
    if (child.stderr) pipeLines(child.stderr, stderr, prefix);
    child.on("error", (error) => {
      // The spawn itself failed (ENOENT, EACCES), so there is no tree to
      // stop and `close` is not guaranteed.
      stderr.write(`${prefix}could not start: ${error.message}\n`);
      running.delete(child);
      stopAll(1);
      settleIfIdle();
    });
    // `exit` stops the others at once; `close`, which waits for the child's
    // output to drain, is what counts it as gone. So the failing child's own
    // error always prints before the run ends.
    child.on("exit", (code, signal) => {
      if (exitCode !== null) return;
      ended = { child, how: signal ? `signal ${signal}` : `exit code ${code}` };
      stopAll(code || 1);
    });
    child.on("close", () => {
      running.delete(child);
      if (ended?.child === child) {
        stderr.write(
          `${prefix}stopped (${ended.how}), so the others were stopped too\n`,
        );
      }
      settleIfIdle();
    });
    return child;
  });

  return {
    done,
    stop: () => {
      if (exitCode === null) {
        stopAll(0);
        return;
      }
      for (const child of running) killTree(child, "SIGKILL");
    },
    pids: children.flatMap((child) =>
      child.pid === undefined ? [] : [child.pid],
    ),
  };
}

/** Whether anything answers at `origin`. Any HTTP status means it is up. */
async function answers(origin) {
  try {
    const res = await fetch(origin, {
      signal: AbortSignal.timeout(READY_PROBE_TIMEOUT_MS),
    });
    await res.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

/**
 * Print both URLs once, the first time both origins answer. Polls until then
 * and stops polling when `done` settles, so nothing outlives the run.
 */
function announceWhenReady(done, out) {
  let finished = false;
  void done.then(() => {
    finished = true;
  });
  const poll = async () => {
    if (finished) return;
    const [paypalEmulator, store] = await Promise.all([
      answers(PAYPAL_EMULATOR_ORIGIN),
      answers(STORE_ORIGIN),
    ]);
    if (finished) return;
    if (paypalEmulator && store) {
      out.write(
        [
          "",
          "PayPal Emulator and the checkout demo are running:",
          `  PayPal Emulator:         ${PAYPAL_EMULATOR_ORIGIN}/dashboard`,
          `  Checkout demo:  ${STORE_ORIGIN}`,
          "Press Ctrl+C to stop both, and again to stop them at once.",
          "",
        ].join("\n") + "\n",
      );
      return;
    }
    setTimeout(() => void poll(), READY_POLL_MS);
  };
  void poll();
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const demoDir = join(root, "examples", "nextjs-checkout");

  // Only a demo that was never installed: a second run starts at once.
  if (!existsSync(join(demoDir, "node_modules"))) {
    console.log(
      "Installing the checkout demo's dependencies (first run only): npm ci in examples/nextjs-checkout",
    );
    const install = spawnSync("npm", ["ci"], {
      cwd: demoDir,
      stdio: "inherit",
      shell: isWindows,
    });
    if (install.status !== 0) {
      console.error(
        "Installing the checkout demo failed, so nothing was started. Fix the error above, then run npm run demo again.",
      );
      return install.status ?? 1;
    }
  }

  const run = supervise(demoChildren(root, process.env));
  for (const signal of /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]))
    process.on(signal, run.stop);
  announceWhenReady(run.done, process.stdout);
  return run.done;
}

// Same entry-point check as scripts/populated-data-dir-gate.mjs, for the
// reason given there: a percent-encoded pathname would compare unequal and
// the script would exit 0 having done nothing.
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  process.exit(await main());
