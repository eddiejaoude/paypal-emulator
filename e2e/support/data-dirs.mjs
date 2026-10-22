/**
 * Where the e2e suite keeps its data, and the one place that says so (#830).
 *
 * Two root directories with different owners sit side by side:
 *
 *   .studio/       the developer's own Studio data: databases, webhook
 *                  history, cassettes, the offline signing key and the
 *                  credential profiles in plaintext. No part of the e2e
 *                  harness may write here.
 *   .studio-e2e/   disposable Playwright data. Every Studio test server owns
 *                  exactly one child of it, which its webServer command wipes
 *                  on boot (e2e/support/reset-data-dir.mjs).
 *
 * The children are named here rather than typed beside each consumer because
 * three consumers have to agree on them and the failure when they drift is
 * silence: playwright.config.ts points each server's STUDIO_DATA_DIR,
 * catalog source and catalog lockfile at a child, the reset helper refuses
 * any directory that is not one of them, and the specs that read a server's
 * files from disk name the same directory the server writes. A spec that
 * typed its own path would keep passing against a stale directory after the
 * server moved.
 *
 * Kept OUT of `.studio/` on purpose: the reset is a recursive delete, and a
 * path mistake beneath the directory holding the developer's credentials has
 * the larger blast radius.
 *
 * Plain JavaScript, like seeded-profile.mjs, because the reset helper runs
 * under bare `node` before a server boots and the TypeScript side imports the
 * same module.
 */

/** The developer's own data directory, relative to the repository root. */
export const DEVELOPER_DATA_DIR = ".studio";

/** The disposable root every e2e Studio server's data dir lives under. */
export const E2E_DATA_ROOT = ".studio-e2e";

/** The generated catalog source a server's "Save" writes, inside its data dir. */
export const E2E_CATALOG_FILE = "paypal.catalog.generated.ts";

/** The catalog id lockfile a server's apply writes, inside its data dir. */
export const E2E_CATALOG_LOCKFILE = "paypal.catalog.lock.json";

/**
 * @param {string} server
 * @returns {string}
 */
function serverDataDir(server) {
  return `${E2E_DATA_ROOT}/${server}`;
}

/**
 * Each Studio test server's data dir, keyed by the server's name in
 * playwright.config.ts. A strict child of E2E_DATA_ROOT apiece, and distinct,
 * because two servers sharing a directory would share a database.
 */
export const E2E_DATA_DIRS = Object.freeze({
  offline: serverDataDir("offline"),
  switch: serverDataDir("switch"),
  setup: serverDataDir("setup"),
  forward: serverDataDir("forward"),
  bypass: serverDataDir("bypass"),
  tunnel: serverDataDir("tunnel"),
  sandbox: serverDataDir("sandbox"),
  destructive: serverDataDir("destructive"),
  surfaces: serverDataDir("surfaces"),
  visual: serverDataDir("visual"),
  "cassette-record": serverDataDir("cassette-record"),
  "cassette-replay": serverDataDir("cassette-replay"),
});

/**
 * Where a COVERAGE=1 run leaves its raw inputs for scripts/coverage-e2e.mjs,
 * relative to the repository root. Named here, beside the server list, because
 * that script refuses a run in which any server of E2E_DATA_DIRS wrote no dump
 * (#1007): a directory typed once in playwright.config.ts and again in the
 * script could drift apart, and the check would then look in the wrong place
 * and report every server missing, or worse, look nowhere. Every COVERAGE=1
 * run empties both before any server boots (e2e/support/coverage-inputs-reset.ts,
 * listed in playwright.config.ts's reporters), so a run never reads what an
 * earlier one left.
 */
export const E2E_V8_COVERAGE_ROOT = ".coverage/e2e-v8";

/**
 * The NODE_V8_COVERAGE directory of one Studio test server.
 *
 * @param {keyof typeof E2E_DATA_DIRS} server
 * @returns {string}
 */
export function serverCoverageDir(server) {
  return `${E2E_V8_COVERAGE_ROOT}/${server}`;
}

/**
 * The browser half's ledger: one record per page e2e/support/coverage-fixture.ts
 * measured, so the report script can tell a page whose coverage never reached
 * monocart's cache from a page that was never opened (#1007).
 */
export const E2E_BROWSER_LEDGER_DIR = ".coverage/e2e-browser";
