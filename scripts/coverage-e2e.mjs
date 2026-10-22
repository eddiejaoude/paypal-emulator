// Generate the E2E coverage report AFTER `playwright test` has finished (#73 §1.2).
//
// Why a separate script and not a reporter/globalTeardown: Playwright tears down
// in the order test teardowns → globalSetup teardowns → globalTeardown files →
// webServer teardown (servers SIGTERM'd, dumps flushed) → reporter.onEnd. So at
// globalTeardown time the servers are still up and the NODE_V8_COVERAGE dumps
// don't exist yet. Running here, after `playwright test` returns, they do.
//
// The browser half was already added to monocart's on-disk cache by
// e2e/support/coverage-fixture.ts during the run; here we add every Studio
// server's dump and generate the combined e2e report.
//
// Before generating anything it checks that both halves arrived whole (#1007).
// A report built from whatever is left reads as a lower percentage over a
// smaller population, and the merge cannot tell that from a real drop: one
// run of an unchanged tree read 62.45% e2e lines against the usual 85%, and
// the `app/**` line floor failed on that alone (#976). The two ways an input
// goes missing without failing a test, read from the code:
//
//   • A server's `next start` dump. Playwright stops each webServer by sending
//     SIGTERM to its process group and waiting `gracefulShutdown.timeout`
//     (15s, playwright.config.ts) for it to close; past that it sends SIGKILL
//     (launchProcess in playwright-core's coreBundle.js), and a SIGKILLed
//     process writes no dump. The run still passes. The directory is no
//     evidence either way: the reset helper, the wait-for-build one-liner and
//     the npx wrapper run under the same NODE_V8_COVERAGE and leave three
//     dumps in it whatever happens to `next start`.
//   • A page's browser coverage. The fixture swallows a failed interim
//     snapshot so that coverage can never fail somebody's test, which also
//     meant nobody heard when one failed. It now writes a ledger record per
//     page instead, and this script reads it.

import { CoverageReport } from "monocart-coverage-reports";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  E2E_BROWSER_LEDGER_DIR,
  E2E_DATA_DIRS,
  E2E_V8_COVERAGE_ROOT,
  serverCoverageDir,
} from "../e2e/support/data-dirs.mjs";
import coverageOptions from "../mcr.config.mjs";

/**
 * Every Studio server a full run boots, by the name its dump directory
 * carries. The same list playwright.config.ts types each server's `name`
 * against, and tests/unit/e2e-server-isolation.test.ts holds the config to
 * exactly one Studio webServer per entry, so a server added there is expected
 * here without anyone editing this file. `Object.keys` answers `string[]`
 * for any object, so the element type is restated as the keys it reads.
 *
 * @type {readonly (keyof typeof E2E_DATA_DIRS)[]}
 */
export const EXPECTED_SERVERS = Object.freeze(
  /** @type {(keyof typeof E2E_DATA_DIRS)[]} */ (Object.keys(E2E_DATA_DIRS)),
);

/**
 * The cache directory monocart keeps under its `outputDir`, where `add()`
 * writes `coverage-<id>.json` and `generate()` reads it back
 * (`cacheDirName` in node_modules/monocart-coverage-reports/lib/index.js).
 */
const MONOCART_CACHE_DIR = path.join(coverageOptions.outputDir, ".cache");

/**
 * Everything this script reads that a run writes, relative to the
 * repository root. Each one only ever gains files during a run (a dump per
 * process, a ledger record per page, a cache entry per page), so a run that
 * starts with the previous run's still in place reads both populations as
 * one: a focused run would pass the server check on the last full run's
 * dumps. `resetE2eCoverageInputs` empties them before any server boots.
 */
export const E2E_COVERAGE_INPUT_DIRS = Object.freeze([
  E2E_V8_COVERAGE_ROOT,
  E2E_BROWSER_LEDGER_DIR,
  MONOCART_CACHE_DIR,
]);

/**
 * Removes every input directory under `root`, so a COVERAGE=1 run reads only
 * what it wrote itself (#1007). Called from
 * e2e/support/coverage-inputs-reset.ts, the reporter that runs before any
 * webServer starts and after the orphan reaper has let a previous run's
 * servers finish writing their dumps.
 *
 * @param {string} root the repository root
 */
export const resetE2eCoverageInputs = (root) => {
  for (const dir of E2E_COVERAGE_INPUT_DIRS) {
    fs.rmSync(path.join(root, dir), { recursive: true, force: true });
  }
};

/**
 * A script only `next start` loads: the build's own server output. None of
 * the helpers sharing the server's NODE_V8_COVERAGE directory touches it.
 */
const NEXT_SERVER_SCRIPT = /^file:.*\/\.next\/server\//;

/** A V8 dump's file name, as Node writes it (`coverage-<pid>-<time>-<n>.json`). */
const DUMP_NAME = /^coverage-.*\.json$/;

/**
 * The file reads the checks make, injectable so a test can hand them a tree
 * without writing one. `list` answers null for a directory that does not
 * exist, which is a finding here rather than an error.
 *
 * @typedef {{
 *   list: (dir: string) => string[] | null,
 *   read: (file: string) => string,
 * }} InputReader
 */

/** @type {InputReader} */
const disk = {
  list: (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : null),
  read: (file) => fs.readFileSync(file, "utf8"),
};

/**
 * Parsed JSON, or the parser's message when `text` is not JSON. A dump cut
 * short by SIGKILL mid-write is exactly that, and it is a finding, so only a
 * SyntaxError is answered here.
 *
 * @param {string} text
 * @returns {{ ok: true, value: unknown } | { ok: false, reason: string }}
 */
const parseJson = (text) => {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    if (error instanceof SyntaxError)
      return { ok: false, reason: error.message };
    throw error;
  }
};

/**
 * True when `value` is a V8 dump that lists a script of the Next build's
 * server output, which is what tells `next start`'s dump from the helpers'.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export const isNextServerDump = (value) => {
  if (typeof value !== "object" || value === null || !("result" in value)) {
    return false;
  }
  const { result } = value;
  return (
    Array.isArray(result) &&
    result.some(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        typeof entry.url === "string" &&
        NEXT_SERVER_SCRIPT.test(entry.url),
    )
  );
};

/**
 * One problem per expected server that left no `next start` dump, and the
 * dump found for each one that did.
 *
 * A server whose directory does not exist was never started under COVERAGE=1
 * in this run, which on a full run cannot happen without Playwright failing
 * first; it is what a focused run looks like, and a focused run measures a
 * smaller population just as surely as a lost dump does.
 *
 * @template {string} S
 * @param {readonly S[]} servers
 * @param {(server: S) => string} dirOf
 * @param {InputReader} [io]
 * @returns {{ problems: string[], dumps: string[] }}
 */
export const serverDumpProblems = (servers, dirOf, io = disk) => {
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const dumps = [];
  for (const server of servers) {
    const dir = dirOf(server);
    const names = io.list(dir);
    if (names === null) {
      problems.push(
        `server "${server}": ${dir} does not exist, so it was not started under COVERAGE=1 in this run. ` +
          "Only the whole suite measures every server: `npm run test:e2e:coverage`, not a focused `playwright test`.",
      );
      continue;
    }
    const candidates = names.filter((name) => DUMP_NAME.test(name)).sort();
    /** @type {string[]} */
    const unreadable = [];
    const found = candidates.find((name) => {
      const parsed = parseJson(io.read(path.join(dir, name)));
      if (!parsed.ok)
        unreadable.push(`${name} is not valid JSON (${parsed.reason})`);
      return parsed.ok && isNextServerDump(parsed.value);
    });
    if (found) {
      dumps.push(path.join(dir, found));
      continue;
    }
    problems.push(
      `server "${server}": none of the ${candidates.length} dump(s) in ${dir} came from \`next start\`, ` +
        "so the server was stopped before it wrote one (SIGKILLed after Playwright's gracefulShutdown timeout, or killed from outside)" +
        (unreadable.length ? `; ${unreadable.join("; ")}` : "") +
        ".",
    );
  }
  return { problems, dumps };
};

/**
 * Where a measured page's coverage ended up, as the fixture last wrote it.
 *
 *   started    written when coverage starts; still there means the page's
 *              teardown never finished (the worker died, or the teardown
 *              timed out). A plain test failure or timeout still runs it.
 *   no-script  the page ran no script at all, so there was nothing to hand
 *              over: a test that asked for `page` and never navigated it
 *              (mcp.spec.ts's afterEach answers over the API and returns).
 *              monocart's add() refuses an empty list, so it is told apart
 *              here rather than read as a loss.
 *   refused    add() answered nothing for a non-empty list. Unreachable with
 *              the installed monocart 3.0.0: add() answers nothing only when
 *              `checkCoverageData` rejects its input (lib/index.js:94,
 *              lib/utils/util.js:137), which for an array means empty, and
 *              the fixture sends an empty list to `no-script` instead.
 *              Kept so a monocart that starts refusing more is reported
 *              rather than read as `cached`.
 *   cached     add() wrote `coverage-<cacheId>.json` into monocart's cache
 *
 * @typedef {(
 *   | { status: "started" }
 *   | { status: "no-script" }
 *   | { status: "refused" }
 *   | { status: "cached", cacheId: string }
 * )} LedgerOutcome
 */

/**
 * What e2e/support/coverage-fixture.ts writes for every page it measures:
 * once when coverage starts, again on each failed interim snapshot, and last
 * with the outcome. One record per attempt: `retry` is Playwright's
 * `testInfo.retry` (0 for the first attempt), and `project` tells apart the
 * same spec run by several projects (chromium, mobile, a11y).
 *
 * @typedef {{
 *   test: string,
 *   project: string,
 *   retry: number,
 *   lostFlushes: string[],
 * } & LedgerOutcome} LedgerRecord
 */

/**
 * The record in `value`, or null when it is not one.
 *
 * @param {unknown} value
 * @returns {LedgerRecord | null}
 */
const asLedgerRecord = (value) => {
  if (typeof value !== "object" || value === null) return null;
  if (!(
    "test" in value &&
    "project" in value &&
    "retry" in value &&
    "lostFlushes" in value &&
    "status" in value
  )) {
    return null;
  }
  const { test, project, retry, lostFlushes, status } = value;
  if (typeof test !== "string" || typeof project !== "string") return null;
  if (typeof retry !== "number" || !Number.isInteger(retry) || retry < 0) {
    return null;
  }
  if (!Array.isArray(lostFlushes)) return null;
  if (!lostFlushes.every((reason) => typeof reason === "string")) return null;
  const attempt = { test, project, retry, lostFlushes };
  if (status === "started" || status === "no-script" || status === "refused") {
    return { ...attempt, status };
  }
  if (status !== "cached" || !("cacheId" in value)) return null;
  const { cacheId } = value;
  if (typeof cacheId !== "string" || cacheId === "") return null;
  return { ...attempt, status, cacheId };
};

/**
 * One problem per page whose browser coverage did not reach monocart's cache
 * whole; how many pages did, how many ran no script to hand over, and how
 * many attempts a later retry replaced.
 *
 * Read before `generate()`, which deletes the cache. No record at all is a
 * problem too: every Chromium page of a COVERAGE=1 run goes through the
 * fixture, so a full run that measured none lost the browser half before it
 * started.
 *
 * A `started` attempt is a loss only when no later attempt of the same test
 * in the same project finished. With retries on (CI runs 2), an attempt whose
 * worker died is retried on a fresh one, and the retry measured the same
 * test, so the population is whole; that attempt counts as neither a page
 * nor a problem.
 *
 * @param {string} ledgerDir
 * @param {string} cacheDir
 * @param {InputReader} [io]
 * @returns {{ problems: string[], pages: number, noScript: number, superseded: number }}
 */
export const browserFlushProblems = (ledgerDir, cacheDir, io = disk) => {
  const names = (io.list(ledgerDir) ?? []).filter((name) =>
    name.endsWith(".json"),
  );
  const cached = new Set(io.list(cacheDir) ?? []);
  if (names.length === 0) {
    return {
      problems: [
        `no page recorded browser coverage in ${ledgerDir}: every Chromium page of a COVERAGE=1 run goes through e2e/support/coverage-fixture.ts, so the browser half is missing.`,
      ],
      pages: 0,
      noScript: 0,
      superseded: 0,
    };
  }
  /** @type {string[]} */
  const problems = [];
  /** @type {LedgerRecord[]} */
  const records = [];
  for (const name of names.sort()) {
    const parsed = parseJson(io.read(path.join(ledgerDir, name)));
    const record = parsed.ok ? asLedgerRecord(parsed.value) : null;
    if (record) {
      records.push(record);
      continue;
    }
    problems.push(
      `${path.join(ledgerDir, name)} is not a ledger record${parsed.ok ? "" : ` (${parsed.reason})`}, so the page it stood for cannot be accounted for.`,
    );
  }

  // The highest attempt of each project and test whose teardown finished.
  // JSON of the pair as the key, so no separator can collide with a title.
  /** @type {Map<string, number>} */
  const lastFinished = new Map();
  for (const record of records) {
    if (record.status === "started") continue;
    const key = JSON.stringify([record.project, record.test]);
    lastFinished.set(key, Math.max(lastFinished.get(key) ?? -1, record.retry));
  }

  let pages = 0;
  let noScript = 0;
  let superseded = 0;
  for (const record of records) {
    // The project as Playwright's list reporter prints it, then the title
    // path, then the attempt when it was a retry.
    const attempt = record.retry > 0 ? ` (retry #${record.retry})` : "";
    const label = `"[${record.project}] ${record.test}${attempt}"`;
    if (record.status === "started") {
      const finished =
        lastFinished.get(JSON.stringify([record.project, record.test])) ?? -1;
      if (finished > record.retry) {
        superseded += 1;
        continue;
      }
    }
    const before = problems.length;
    if (record.lostFlushes.length > 0) {
      problems.push(
        `${label}: ${record.lostFlushes.length} snapshot(s) taken before a navigation failed, so what the page ran before it was lost (${record.lostFlushes.join("; ")}).`,
      );
    }
    if (record.status === "started") {
      problems.push(
        `${label}: coverage started but the page's teardown never finished, and no later retry of it did, so none of it reached monocart.`,
      );
    } else if (record.status === "refused") {
      problems.push(
        `${label}: monocart's add() answered nothing for the page's coverage, so none of it reached the cache.`,
      );
    } else if (
      record.status === "cached" &&
      !cached.has(`coverage-${record.cacheId}.json`)
    ) {
      problems.push(
        `${label}: handed to monocart as ${record.cacheId}, but ${cacheDir} holds no coverage-${record.cacheId}.json.`,
      );
    }
    if (problems.length > before) continue;
    if (record.status === "no-script") noScript += 1;
    else pages += 1;
  }
  return { problems, pages, noScript, superseded };
};

async function main() {
  const servers = serverDumpProblems(EXPECTED_SERVERS, serverCoverageDir);
  const browser = browserFlushProblems(
    E2E_BROWSER_LEDGER_DIR,
    MONOCART_CACHE_DIR,
  );
  const problems = [...servers.problems, ...browser.problems];
  if (problems.length > 0) {
    console.error(
      "\u2717 The e2e coverage half is missing inputs, so no report was generated. " +
        "One built from what is left would measure a smaller population and hand it to the merge as the whole suite (#1007):",
    );
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error(
      `The inputs are left in ${E2E_COVERAGE_INPUT_DIRS.join(", ")}. ` +
        "Copy them aside before running the suite again: its first step deletes them.",
    );
    process.exit(1);
  }

  const report = new CoverageReport(coverageOptions);
  for (const server of EXPECTED_SERVERS) {
    await report.addFromDir(serverCoverageDir(server));
  }
  const results = await report.generate();

  if (!results) {
    console.error(
      "\u2717 No e2e coverage was collected. Run with COVERAGE=1 " +
        "(e.g. `npm run test:e2e:coverage`) so the servers dump V8 data.",
    );
    process.exit(1);
  }

  // Labelled with its source, like the merged half: the gate's own line
  // percentage comes from `DA:` records in lcov.info and differs from
  // monocart's mapped count, and two unlabelled figures teach a reader to
  // trust neither (#309).
  console.log(
    `\u2713 E2E coverage, by monocart's own count: ${results.summary.lines.pct}% lines, ` +
      `${results.summary.branches.pct}% branches ` +
      `(from ${servers.dumps.length} server dumps and ${browser.pages} browser pages; ` +
      `${browser.noScript} more pages ran no script, ` +
      `${browser.superseded} attempts were replaced by a retry) \u2192 ${results.reportPath}`,
  );
}

// Importable for tests; only reports when run as the script.
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}
