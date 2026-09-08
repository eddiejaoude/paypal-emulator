// Generate the E2E coverage report AFTER `playwright test` has finished (#73 §1.2).
//
// Why a separate script and not a reporter/globalTeardown: Playwright tears down
// in the order test teardowns → globalSetup teardowns → globalTeardown files →
// webServer teardown (servers SIGTERM'd, dumps flushed) → reporter.onEnd. So at
// globalTeardown time the servers are still up and the NODE_V8_COVERAGE dumps
// don't exist yet. Running here, after `playwright test` returns, they do.
//
// The browser half was already added to monocart's on-disk cache by
// e2e/support/coverage-fixture.ts during the run; here we add the six servers'
// dumps and generate the combined e2e report.

import { CoverageReport } from "monocart-coverage-reports";
import fs from "node:fs";
import path from "node:path";
import coverageOptions from "../mcr.config.mjs";

const V8_DIR = ".coverage/e2e-v8";

const report = new CoverageReport(coverageOptions);

let addedServerDirs = 0;
if (fs.existsSync(V8_DIR)) {
  for (const name of fs.readdirSync(V8_DIR)) {
    const dir = path.join(V8_DIR, name);
    if (fs.statSync(dir).isDirectory()) {
      // Each server's NODE_V8_COVERAGE dir holds one or more raw dumps
      // (the npx wrapper writes one with no app code — entryFilter drops it).
      await report.addFromDir(dir);
      addedServerDirs += 1;
    }
  }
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
    `(from ${addedServerDirs} server dump dir(s) + browser fixture) \u2192 ${results.reportPath}`,
);
