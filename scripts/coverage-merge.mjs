// Merge the unit and e2e raw V8 coverage into one honest report (#73 §1.3).
//
// Both halves are V8 (never istanbul), so branch counting stays consistent.
// `all` runs HERE and only here: it injects every never-covered source file at
// 0%, after the merge's tested-file map is built from the real unit+e2e data, so
// it can't clobber coverage either suite actually measured.

import { CoverageReport } from "monocart-coverage-reports";
import {
  isMeasuredSource,
  normalizeTurbopackSourcePath,
  untestedAll,
} from "./coverage-common.mjs";

const report = new CoverageReport({
  name: "Studio merged coverage",
  baseDir: process.cwd(),
  outputDir: "coverage/merged",
  // The two raw dirs written by the unit provider and coverage-e2e.mjs.
  inputDir: ["coverage/unit/raw", "coverage/e2e/raw"],
  // The raw source maps are re-read here, so the client chunks' Turbopack
  // source names need the same normalization the e2e report applies (#93).
  sourcePath: normalizeTurbopackSourcePath,
  sourceFilter: isMeasuredSource,
  all: untestedAll,
  // v8 html for humans, lcovonly for the gate.
  reports: ["v8", "lcovonly"],
  lcov: true,
});

const results = await report.generate();

if (!results) {
  console.error(
    "\u2717 Nothing to merge. Expected raw data in coverage/unit/raw and " +
      "coverage/e2e/raw — run `npm run test:unit` and `npm run test:e2e:coverage` first.",
  );
  process.exit(1);
}

console.log(
  `\u2713 Merged coverage: ${results.summary.lines.pct}% lines \u2192 ${results.reportPath}`,
);
