/**
 * Where the e2e suite keeps its data, and the one place that says so (#830).
 *
 * Two root directories with different owners sit side by side:
 *
 *   .paypal-emulator/       the developer's own PayPal Emulator data: databases, webhook
 *                  history, cassettes, the offline signing key and the
 *                  credential profiles in plaintext. No part of the e2e
 *                  harness may write here.
 *   .paypal-emulator-e2e/   disposable Playwright data. Every PayPal Emulator test server owns
 *                  exactly one child of it, which its webServer command wipes
 *                  on boot (e2e/support/reset-data-dir.mjs).
 *
 * The children are named here rather than typed beside each consumer because
 * three consumers have to agree on them and the failure when they drift is
 * silence: playwright.config.ts points each server's PAYPAL_EMULATOR_DATA_DIR,
 * catalog source and catalog lockfile at a child, the reset helper refuses
 * any directory that is not one of them, and the specs that read a server's
 * files from disk name the same directory the server writes. A spec that
 * typed its own path would keep passing against a stale directory after the
 * server moved.
 *
 * Kept OUT of `.paypal-emulator/` on purpose: the reset is a recursive delete, and a
 * path mistake beneath the directory holding the developer's credentials has
 * the larger blast radius.
 *
 * Plain JavaScript, like seeded-profile.mjs, because the reset helper runs
 * under bare `node` before a server boots and the TypeScript side imports the
 * same module.
 */

import fs from "node:fs";
import path from "node:path";

/** The developer's own data directory, relative to the repository root. */
export const DEVELOPER_DATA_DIR = ".paypal-emulator";

/** The disposable root every e2e PayPal Emulator server's data dir lives under. */
export const E2E_DATA_ROOT = ".paypal-emulator-e2e";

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
 * Each PayPal Emulator test server's data dir, keyed by the server's name in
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
 * Data dirs for PayPal Emulator servers that a tool starts rather than the
 * e2e suite: the docs screenshot generator (scripts/docs-screenshots, #1428).
 * The reset helper accepts these exactly as it accepts E2E_DATA_DIRS. They
 * are a separate map because scripts/coverage-e2e.mjs expects a coverage dump
 * from every server in E2E_DATA_DIRS, and no e2e run starts these.
 */
export const TOOL_DATA_DIRS = Object.freeze({
  "docs-screenshots": serverDataDir("docs-screenshots"),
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
 * The NODE_V8_COVERAGE directory of one PayPal Emulator test server.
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

/** Where monocart writes the e2e report: mcr.config.mjs's `outputDir`. */
export const E2E_COVERAGE_REPORT_DIR = "coverage/e2e";

/**
 * The cache monocart keeps under its `outputDir`, where the fixture's `add()`
 * writes `coverage-<id>.json` and `generate()` reads it back and deletes it
 * (`cacheDirName` in node_modules/monocart-coverage-reports/lib/index.js).
 */
export const E2E_COVERAGE_CACHE_DIR = `${E2E_COVERAGE_REPORT_DIR}/.cache`;

/**
 * Everything scripts/coverage-e2e.mjs reads that a run writes. Each one only
 * ever gains files during a run (a dump per process, a ledger record per
 * page, a cache entry per page), so a run that starts with the previous
 * run's still in place reads both populations as one: a focused run would
 * pass the server check on the last full run's dumps.
 */
export const E2E_COVERAGE_INPUT_DIRS = Object.freeze([
  E2E_V8_COVERAGE_ROOT,
  E2E_BROWSER_LEDGER_DIR,
  E2E_COVERAGE_CACHE_DIR,
]);

/**
 * Removes every input directory under `root`, so a COVERAGE=1 run reads only
 * what it wrote itself (#1007). Called from
 * e2e/support/coverage-inputs-reset.ts, the reporter that runs before any
 * webServer starts and after the orphan reaper has let a previous run's
 * servers finish writing their dumps. Here rather than beside the checks in
 * scripts/coverage-e2e.mjs because Playwright loads that reporter as
 * CommonJS, and the script's `import.meta` and top-level await do not load
 * that way.
 *
 * @param {string} root the repository root
 */
export function resetE2eCoverageInputs(root) {
  for (const dir of E2E_COVERAGE_INPUT_DIRS) {
    fs.rmSync(path.join(root, dir), { recursive: true, force: true });
  }
}
