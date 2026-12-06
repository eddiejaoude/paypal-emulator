#!/usr/bin/env node
/**
 * clean — deletes the build, test and coverage output that piles up in a
 * checkout, and nothing else.
 *
 *   npm run clean
 *
 * Removes, from the repository root, only DIRECTORIES with these names:
 *
 *   .next/              next build / next dev
 *   out/                npm run docs:export (the public docs site)
 *   coverage/           coverage reports (unit, e2e, merged)
 *   .coverage/          raw V8 dumps behind them
 *   playwright-report/  Playwright's HTML report
 *   test-results/       Playwright's per-test output
 *   .tmp-*              unit-test scratch dirs (the catalog suites)
 *
 * Every one is ignored by `.gitignore`, so nothing here is ever a tracked file.
 * The list is an allowlist on purpose. `.paypal-emulator/` holds the
 * developer's own databases and credential profiles, and
 * `.paypal-emulator-e2e/` the e2e data: deleting the first destroys the
 * developer's own data, which nothing may do without asking, and the second belongs to
 * whichever test server is running, which is also why `git clean -fdX` is not
 * the answer (it takes `.paypal-emulator/` and `.env.local` with it). A name
 * that only resembles an entry, such as the tracked `coverage-floors.json`, is
 * left alone.
 *
 * Do not run it while the unit suite is running: the catalog tests keep their
 * scratch files in `.tmp-*` directories at the root.
 *
 * Exit code 0 whether or not anything existed.
 */

import { readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Directory names removed exactly as written. */
export const CLEAN_DIRS = [
  ".next",
  "out",
  "coverage",
  ".coverage",
  "playwright-report",
  "test-results",
];

/** Directory name prefix removed for every match (`.tmp-*`). */
export const CLEAN_PREFIX = ".tmp-";

/**
 * Removes every clean target directly under `root` and returns the names it
 * removed, sorted. A file or a symlink that carries a target's name is not
 * output this script knows the origin of, so it stays.
 *
 * @param {string} root
 * @returns {string[]}
 */
export function clean(root) {
  const removed = readdirSync(root, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        (CLEAN_DIRS.includes(entry.name) ||
          entry.name.startsWith(CLEAN_PREFIX)),
    )
    .map((entry) => entry.name)
    .sort();
  for (const name of removed) {
    rmSync(join(root, name), { recursive: true, force: true });
  }
  return removed;
}

function main() {
  const removed = clean(resolve(import.meta.dirname, ".."));
  if (removed.length === 0) {
    console.log("Nothing to remove.");
    return;
  }
  for (const name of removed) console.log(`Removed ${name}/`);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
