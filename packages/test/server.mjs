/**
 * One isolated PayPal Emulator process: `next start` from a checkout's
 * existing build, on a loopback port, with a data directory of its own.
 *
 * The boot half of two callers, kept in one place so they cannot drift: the
 * test helper's `start()` (./index.mjs, #1201) and `npm run workflows:run`
 * (scripts/workflows-run.mjs, #352), where it was first written. Each caller
 * decides the port, the data directory and the environment; this module
 * spawns the server, keeps the tail of its output for a failure message,
 * waits until it is ready, and stops it.
 *
 * No PayPal Emulator code is imported here: the server is reached over
 * loopback HTTP only, as every caller of the package reaches it.
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** How long PayPal Emulator may take to answer its first request. */
export const BOOT_TIMEOUT_MS = 60_000;
/** How long a stop waits for SIGTERM to end the server before SIGKILL. */
const STOP_GRACE_MS = 10_000;
/** Server output kept for the boot failure message. */
const LOG_LINES_KEPT = 200;

/**
 * The environment the run's PayPal Emulator starts with. Everything that names a
 * file or a port points into the run's own directory and port, so nothing
 * reaches the developer's PayPal Emulator: PAYPAL_EMULATOR_MOCK_URL above all, or the proxy
 * would forward offline calls to the emulator on port 2999.
 *
 * The child reads no `.env` file itself. `run` has already loaded them with
 * @next/env in production mode, as `next start` would, and that sets
 * `__NEXT_PROCESSED_ENV`, which reaches the child through the spread below;
 * `next start` calls `loadEnvConfig` without `forceReload`
 * (node_modules/next/dist/server/config.js), and @next/env returns early on
 * that marker. So `base` is everything the child sees, `.env.local`
 * included. PAYPAL_ENVIRONMENT is still blanked: the live refusal has
 * already read it, and a non-live value from `.env.local` would otherwise
 * reach the child, whose boot check warns that the variable is no longer
 * read (lib/env-flags.ts `assertNoLiveIntent`).
 *
 * That paragraph is `npm run workflows:run`'s case. The test helper's
 * `start()` loads no `.env` file itself, and which files its child reads
 * depends on the process that called it. When that process never ran
 * @next/env, the child loads the checkout's own `.env` files. When it did
 * (a Next.js app's Vitest setup or Playwright config often does), the
 * marker reaches the child through the same spread, and the child loads
 * none: it sees the caller's environment only. Either way every variable set
 * here wins: `next start` never overwrites one already in the environment.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ port: number; dataDir: string; sandbox: boolean }} input
 * @returns {Record<string, string | undefined> & { PAYPAL_EMULATOR_DATA_DIR: string }}
 */
export function paypalEmulatorEnv(base, { port, dataDir, sandbox }) {
  return {
    ...base,
    PAYPAL_ENVIRONMENT: "",
    PAYPAL_EMULATOR_OFFLINE: sandbox ? "" : "1",
    PAYPAL_EMULATOR_DATA_DIR: dataDir,
    PAYPAL_EMULATOR_CATALOG_FILE: join(dataDir, "paypal.catalog.ts"),
    PAYPAL_EMULATOR_CATALOG_LOCKFILE: join(dataDir, "paypal.catalog.lock.json"),
    PAYPAL_EMULATOR_MOCK_URL: `http://127.0.0.1:${port}/api/mock`,
  };
}

/**
 * Listen on 127.0.0.1:`port`, close again, and answer the port that was
 * bound: 0 lets the operating system choose. Rejects with the listen error,
 * EADDRINUSE when something already holds the port.
 *
 * @param {number} port
 * @returns {Promise<number>}
 */
async function bindAndRelease(port) {
  const server = createServer();
  server.listen(port, "127.0.0.1");
  // `once` rejects on the server's `error` event, so a failed listen throws.
  await once(server, "listening");
  const address = server.address();
  server.close();
  await once(server, "close");
  if (address && typeof address === "object") return address.port;
  throw new Error("The operating system did not assign a port.");
}

/**
 * A loopback port nothing is listening on, chosen by the operating system.
 *
 * @returns {Promise<number>}
 */
export async function freePort() {
  return bindAndRelease(0);
}

/**
 * Whether nothing holds 127.0.0.1:`port`, so a server can bind it now. Any
 * listen error other than the port being in use is thrown as it is.
 *
 * @param {number} port
 * @returns {Promise<boolean>}
 */
export async function isPortFree(port) {
  try {
    await bindAndRelease(port);
    return true;
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "EADDRINUSE") {
      return false;
    }
    throw err;
  }
}

/**
 * Start `next start` for the checkout at `root`, bound to 127.0.0.1:`port`,
 * with exactly `env`. Nothing is awaited here: the server may still be
 * booting, or may already have failed, when this returns.
 *
 * `env.PAYPAL_EMULATOR_DATA_DIR` is how the ready wait knows its own server:
 * the readiness answer names the data directory it serves, and an answer
 * naming another one comes from a server that already held the port.
 *
 * @param {{ root: string; port: number; env: Record<string, string | undefined> & { PAYPAL_EMULATOR_DATA_DIR: string } }} input
 */
export function spawnPayPalEmulator({ root, port, env }) {
  const baseUrl = `http://127.0.0.1:${port}`;
  /** @type {string[]} */
  const log = [];
  let exited = false;
  const { promise: closed, resolve: markClosed } = Promise.withResolvers();
  /** @param {unknown} chunk */
  const keep = (chunk) => {
    log.push(...String(chunk).split("\n").filter(Boolean));
    log.splice(0, Math.max(0, log.length - LOG_LINES_KEPT));
  };
  const child = spawn(
    process.execPath,
    [
      join(root, "node_modules", "next", "dist", "bin", "next"),
      "start",
      "-p",
      String(port),
      "-H",
      "127.0.0.1",
    ],
    { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  child.once("exit", () => {
    exited = true;
    markClosed(undefined);
  });
  // A spawn that fails emits `error` and never `exit`; the boot wait
  // then reports it with this line.
  child.once("error", (err) => {
    log.push(`PayPal Emulator could not start: ${err.message}`);
    exited = true;
    markClosed(undefined);
  });

  /** @type {Promise<void> | undefined} */
  let stopping;
  return {
    baseUrl,
    /** The process id, for a caller that has to find the server again. */
    pid: child.pid,
    /** Whether the server has exited, on its own or after `stop`. */
    exited: () => exited,
    /**
     * The last `count` lines the server wrote to stdout and stderr, oldest
     * first.
     *
     * @param {number} count
     */
    lastLines: (count) => log.slice(-count),
    /**
     * Wait until the server is ready, or say why it never will be.
     *
     * @param {number} [timeoutMs]
     */
    waitUntilReady: (timeoutMs = BOOT_TIMEOUT_MS) =>
      waitForPayPalEmulator(
        port,
        env.PAYPAL_EMULATOR_DATA_DIR,
        () => exited,
        timeoutMs,
      ),
    /**
     * SIGTERM, then SIGKILL if it is still running after STOP_GRACE_MS, and
     * resolve once it has exited. Calling it again returns the same stop.
     *
     * @returns {Promise<void>}
     */
    stop: () =>
      (stopping ??= (async () => {
        if (exited) return;
        child.kill("SIGTERM");
        const forced = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
        await closed;
        clearTimeout(forced);
      })()),
    /**
     * SIGKILL at once, for a process that is exiting and cannot wait for
     * `stop`.
     */
    kill: () => {
      if (!exited) child.kill("SIGKILL");
    },
  };
}

/**
 * Wait until the run's PayPal Emulator is ready, or say why it never will.
 * Ready is `GET /api/paypal-emulator/ready` answering 200 (the database is
 * open and the offline samples are loaded, #1258) for `dataDir`. A 200 that
 * names another data directory comes from a server that already held the
 * port: the one just spawned is about to fail with EADDRINUSE, and every
 * call made now would reach the other one. A 200 that names none is either
 * that, or the spawned server itself running a build older than the
 * readiness answer's `dataDir`, so the reason names both.
 *
 * @param {number} port
 * @param {string} dataDir
 * @param {() => boolean} exited
 * @param {number} timeoutMs
 * @returns {Promise<string | null>} null when ready, else the reason
 */
async function waitForPayPalEmulator(port, dataDir, exited, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = "no answer yet";
  while (Date.now() < deadline) {
    if (exited()) return "PayPal Emulator exited before it answered.";
    try {
      const res = await fetch(
        `http://127.0.0.1:${port}/api/paypal-emulator/ready`,
        { signal: AbortSignal.timeout(2_000) },
      );
      if (res.ok) {
        const raw = await res.text();
        let answer;
        try {
          answer = JSON.parse(raw);
        } catch {
          // A 200 that is not JSON is not PayPal Emulator's readiness answer.
          answer = null;
        }
        if (answer?.dataDir === dataDir) return null;
        if (typeof answer?.dataDir !== "string") {
          // The package is linked, so always the current source, while the
          // checkout's `.next` is whatever was last built.
          return `The server on port ${port} answered ready but names no data directory, so it is not known to be the one just started: either another server holds the port, or the build in the checkout predates this check. Run npm run build in the checkout, then try again.`;
        }
        return `Another server answers on port ${port}: its readiness answer names the data directory ${answer.dataDir}, not ${dataDir}, so it is not the server just started.`;
      }
      last = `HTTP ${res.status}`;
    } catch (err) {
      // Not listening yet, most likely; the deadline decides when to stop,
      // and the last reason is what the timeout message reports.
      last =
        err instanceof Error ? (err.cause?.code ?? err.message) : String(err);
    }
    await delay(250);
  }
  return `PayPal Emulator did not answer within ${timeoutMs / 1000} s (last: ${last}).`;
}
