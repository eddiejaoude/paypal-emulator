// Flake policy (#73 Part 3): CI runs with `retries: 2`, which silently absorbs
// flakes. This surfaces every test that FAILED then PASSED on retry, from
// Playwright's JSON reporter, into the job step summary so they get fixed rather
// than hidden. Never fails the build — it only reports.

import fs from "node:fs";

const FILE = process.argv[2] || "playwright-report/results.json";

if (!fs.existsSync(FILE)) {
  console.log(
    `No Playwright JSON report at ${FILE}, so there is nothing to flag.`,
  );
  process.exit(0);
}

const report = JSON.parse(fs.readFileSync(FILE, "utf8"));
const flaky = [];

const walk = (suite, file) => {
  const suiteFile = suite.file || file;
  for (const spec of suite.specs || []) {
    for (const test of spec.tests || []) {
      const results = test.results || [];
      const retriedButPassed =
        test.status === "flaky" ||
        (results.length > 1 && results[results.length - 1].status === "passed");
      if (retriedButPassed) {
        flaky.push({
          title: spec.title,
          file: spec.file || suiteFile || "",
          retries: Math.max(0, results.length - 1),
        });
      }
    }
  }
  for (const child of suite.suites || []) walk(child, suiteFile);
};

for (const suite of report.suites || []) walk(suite);

let md = "## Flaky tests (retried but passed)\n\n";
if (flaky.length === 0) {
  md += "None: no test needed a retry. \u2705\n";
} else {
  md +=
    "These passed only on retry; `retries: 2` hid the flake. Fix them rather than absorb them.\n\n" +
    "| Test | File | Retries |\n|---|---|---|\n";
  for (const f of flaky)
    md += `| ${f.title} | \`${f.file}\` | ${f.retries} |\n`;
}

console.log(md);
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
}
