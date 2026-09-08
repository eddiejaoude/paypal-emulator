// Merge the unit and e2e raw V8 coverage into one honest report (#73 §1.3).
//
// Both halves are V8 (never istanbul), so branch counting stays consistent.
// `all` runs HERE and only here: it injects every never-covered source file at
// 0%, after the merge's tested-file map is built from the real unit+e2e data, so
// it can't clobber coverage either suite actually measured.

import { CoverageReport } from "monocart-coverage-reports";
import {
  emptyRawInputs,
  isMeasuredSource,
  normalizeTurbopackSourcePath,
  untestedAll,
} from "./coverage-common.mjs";

/** The two halves, and the command that writes each. Both are required. */
const INPUTS = [
  { dir: "coverage/unit/raw", command: "npm run test:unit" },
  { dir: "coverage/e2e/raw", command: "npm run test:e2e:coverage" },
];

// Refused BEFORE generate(), because monocart does not refuse: a missing
// inputDir is skipped with an "Input coverage not exists" log line and the
// report is produced from the surviving half — measured here as exit 0 and a
// plausible 87.65% over the e2e half alone with coverage/unit/raw moved away.
// Since a failing `npm run test:unit` clears coverage/unit and writes nothing,
// that state is reachable by running the gate's own commands in order, and the
// number it printed was the wrong-population number #231 exists to stop. The
// check below is the "Nothing to merge" rule this script already had, applied
// per half, which is what it should always have meant.
const empty = emptyRawInputs(INPUTS.map((input) => input.dir));

if (empty.length > 0) {
  const byDir = new Map(INPUTS.map((input) => [input.dir, input.command]));
  console.error(
    "\u2717 Nothing to merge: a merged report needs BOTH halves, and " +
      `${empty.length} of ${INPUTS.length} carry no V8 dumps.`,
  );
  for (const half of empty) {
    console.error(
      `  ${half.dir}: ${half.json} json file(s), 0 coverage-*.json — ` +
        `run \`${byDir.get(half.dir)}\`.` +
        (half.json > 0
          ? " (Files are there but none is a dump: if monocart's raw naming" +
            " changed, this check needs updating rather than the suite re-running.)"
          : ""),
    );
  }
  console.error(
    "  Merging one half would report a percentage over the wrong population" +
      " and exit 0 (#231).",
  );
  process.exit(1);
}

const report = new CoverageReport({
  name: "Studio merged coverage",
  baseDir: process.cwd(),
  outputDir: "coverage/merged",
  // The two raw dirs written by the unit provider and coverage-e2e.mjs.
  inputDir: INPUTS.map((input) => input.dir),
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

// Reached only when both halves held dumps and monocart still produced
// nothing, so the raw data is unreadable rather than missing — a different
// fault from the one above, and worth saying so.
if (!results) {
  console.error(
    "\u2717 Nothing to merge: both raw directories hold coverage-*.json dumps, " +
      "yet monocart produced no report — the raw data is unreadable, not absent.",
  );
  process.exit(1);
}

// Labelled with its source, because the gate prints its own line percentage
// seconds later from `coverage/merged/lcov.info` and the two differ by over a
// point: monocart counts the lines its v8-to-source mapping produced, the
// gate counts `DA:` records. Two unlabelled figures in one step teach a
// reader to trust neither (#309).
console.log(
  `\u2713 Merged coverage, by monocart's own count: ` +
    `${results.summary.lines.pct}% lines, ` +
    `${results.summary.branches.pct}% branches \u2192 ${results.reportPath}\n` +
    `  The floors are enforced against coverage/merged/lcov.info by ` +
    `\`npm run coverage:gate\`, whose percentages are the authoritative ones.`,
);
