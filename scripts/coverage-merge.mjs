// Merge the unit and e2e raw V8 coverage into one honest report (#73 §1.3).
//
// Both halves are V8 (never istanbul), so branch counting stays consistent.
// `all` runs HERE and only here: it injects every never-covered source file at
// 0%, after the merge's tested-file map is built from the real unit+e2e data, so
// it can't clobber coverage either suite actually measured.
//
// Lines are monocart's merge. Branches are not: monocart keeps both halves'
// copy of a branch whenever their mapped offsets differ by a character, so
// the lcov's branches are rebuilt per source construct after it is written
// (#976, `unionBranches` in coverage-common.mjs).

import fs from "node:fs";
import { CoverageReport } from "monocart-coverage-reports";
import {
  emptyRawInputs,
  isMeasuredSource,
  normalizeTurbopackSourcePath,
  unionBranches,
  untestedAll,
  withUnionedBranches,
} from "./coverage-common.mjs";

const OUTPUT_DIR = "coverage/merged";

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
      `  ${half.dir}: ${half.json} json file(s), 0 coverage-*.json. ` +
        `Run \`${byDir.get(half.dir)}\`.` +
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
  name: "PayPal Emulator merged coverage",
  baseDir: process.cwd(),
  outputDir: OUTPUT_DIR,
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
      "yet monocart produced no report: the raw data is unreadable, not absent.",
  );
  process.exit(1);
}

// The branch population is rebuilt from each file's own source, so it is the
// same on every run of one tree, and the halves only decide which outcomes
// were taken. `unplaced` counts the reported locations that credited no
// source outcome, which monocart would have added as branches of their own,
// split by count: a positive one is a hit the union discarded, so a rise in
// that number is the merged figure under-counting and has to be visible on
// its own rather than inside one total (#976 review).
const unioned = new Map();
const unplaced = { taken: 0, missed: 0 };
for (const file of results.files) {
  const union = unionBranches({
    sourcePath: file.sourcePath,
    source: file.source ?? "",
    locations: file.data?.branches ?? [],
    ignores: file.data?.ignores ?? [],
  });
  unioned.set(file.sourcePath, union.branches);
  unplaced.taken += union.unplaced.taken;
  unplaced.missed += union.unplaced.missed;
}
const lcovPath = `${OUTPUT_DIR}/lcov.info`;
fs.writeFileSync(
  lcovPath,
  withUnionedBranches(fs.readFileSync(lcovPath, "utf8"), unioned),
);
const outcomes = [...unioned.values()].reduce(
  (sum, branches) =>
    sum + branches.reduce((n, branch) => n + branch.counts.length, 0),
  0,
);

// Labelled with its source, because the gate prints its own line percentage
// seconds later from `coverage/merged/lcov.info` and the two differ by over a
// point: monocart counts the lines its v8-to-source mapping produced, the
// gate counts `DA:` records. Two unlabelled figures in one step teach a
// reader to trust neither (#309). monocart's branch percentage is not
// printed: it is over the double-counted population the lcov no longer has.
console.log(
  `\u2713 Merged coverage, by monocart's own count: ` +
    `${results.summary.lines.pct}% lines \u2192 ${results.reportPath}\n` +
    `  Branches unioned per source construct (#976): ${outcomes} outcomes in ` +
    `${lcovPath}. Reported locations that matched no outcome and were not ` +
    `counted: ${unplaced.taken} with a positive count (hits discarded), ` +
    `${unplaced.missed} with a count of 0.\n` +
    `  The floors are enforced against ${lcovPath} by ` +
    `\`npm run coverage:gate\`, whose percentages are the authoritative ones.`,
);
