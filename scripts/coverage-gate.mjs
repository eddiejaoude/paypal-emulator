// Coverage gate over the MERGED report (#73 §1.4/§1.5, without Codecov — every
// gate lives in this repo's CI).
//
// Two gates:
//   1. Project floors — the total and per-directory percentages of every
//      measured source dir (lib/**, app/**, components/**) must not drop below
//      the committed floors in coverage-floors.json, for LINES and for
//      BRANCHES. Floors only ratchet up; the script prints "bump the floor"
//      when the highest integer floor that leaves at least 0.25 points clear is
//      above the current floor, and "no headroom" when a metric is within 0.25
//      of its current floor, because a floor equal to the figure that set it
//      gates whoever merges next rather than the branch that raised it (#428).
//      Both notes are advisory: neither can change the exit code.
//      Branches are gated because lines alone said 93% while decisions were
//      at 74%, and a file can reach 100% lines with under half its branches
//      taken (#309).
//   2. Patch gate — the lines this branch ADDS to lib/app/components (from
//      `git diff -U0 <base>...HEAD`), intersected with the merged lcov DA lines,
//      must be >=80% covered. A changed file the figure cannot count is skipped
//      and named under its reason: not in the merged report at all, or in it
//      with no DA entry on any added line (#757).
//
// Output: a markdown table to $GITHUB_STEP_SUMMARY, and on a non-fork PR one
// upserted `gh pr comment` (marker-based, so it edits in place).
//
// Exit codes:
//   0  both gates pass
//   1  a project floor regressed, a measured dir has no floor, or a measured
//      key names no file on disk
//   2  the patch gate failed (project floors OK)
//   3  the merged lcov.info is missing (run the merge first)

import { execSync } from "node:child_process";
import fs from "node:fs";
import {
  parseLcov,
  linesPct,
  branchesPct,
  isMeasuredSource,
  unresolvedSources,
  floorState,
  FLOOR_NOTES,
  GATED_METRICS,
  MERGED_HEADROOM_POINTS,
  SOURCE_DIRS,
} from "./coverage-common.mjs";
import { scrubGitEnv } from "./git-env.mjs";

const LCOV = "coverage/merged/lcov.info";
const FLOORS = "coverage-floors.json";
const PATCH_TARGET = 80;
const MARKER = "<!-- coverage-gate -->";

if (!fs.existsSync(LCOV)) {
  console.error(
    `\u2717 ${LCOV} not found. Run \`npm run coverage:merge\` (which needs ` +
      `unit + e2e raw data) before the gate.`,
  );
  process.exit(3);
}

const floors = JSON.parse(fs.readFileSync(FLOORS, "utf8"));
const files = parseLcov(fs.readFileSync(LCOV, "utf8"));

// And before any percentage: a report has to CARRY each gated metric. Both
// percentages answer 100 for an empty population, which is right for a scope
// with no branches and wrong for a report with no branch data at all: an
// lcov.info stripped of its `BRDA:` records passed all four branch floors at
// 100.00% and exit 0, and a zero-byte one passed all eight rows (found in
// review of #316). The population is the report, so the refusal belongs
// here, next to the phantom-key one, rather than inside the percentage.
const population = {
  lines: [...files.values()].reduce((n, data) => n + data.da.size, 0),
  branches: [...files.values()].reduce((n, data) => n + data.brda.length, 0),
};
const missingMetric = GATED_METRICS.filter((metric) => !population[metric]);
if (files.size === 0 || missingMetric.length) {
  console.error(
    `\u2717 ${LCOV} carries no ${files.size === 0 ? "records at all" : `${missingMetric.join(" or ")} data`}, so ` +
      `the floor(s) for it would pass on an empty population. Re-run ` +
      `\`npm run test:e2e:coverage\` and \`npm run coverage:merge\`: a report ` +
      `written by a half that produced no dumps, or by a writer that stopped ` +
      `emitting a metric, is not evidence.`,
  );
  process.exit(1);
}

// Before any percentage: every measured key must name a file. A key that
// resolves to nothing does not merely add a row — the real file gets injected
// at 0% beside the phantom, so one file is counted twice and the floors are
// computed over a population that does not exist (#223). Fix the report,
// never the floor.
const unresolved = unresolvedSources(files);
if (unresolved.length) {
  console.error(
    `\u2717 ${unresolved.length} measured coverage key(s) name no file on ` +
      `disk:\n${unresolved.map((p) => `    ${p}`).join("\n")}\n` +
      `  Their lines are charged to a phantom and the real files are counted ` +
      `again at 0%. Two causes:\n` +
      `    • a source path normalizeTurbopackSourcePath ` +
      `(scripts/coverage-common.mjs) did not bring back to a repo-relative ` +
      `path: fix the normalizer;\n` +
      `    • a report merged against a stale build: a measured file was ` +
      `renamed or deleted and its old path is still in the raw data, so ` +
      `re-run \`npm run test:e2e:coverage\` (which rebuilds) and ` +
      `\`npm run coverage:merge\`.`,
  );
  process.exit(1);
}

// Every git subprocess runs on an environment with the GIT_* variables
// stripped: .husky/pre-push runs this script, and in a linked worktree git
// exports an absolute GIT_DIR into a hook's environment, which would point
// these calls at the worktree's gitdir rather than the checkout's.
//
// The three calls that go through here (rev-parse --verify, diff
// --name-only, diff -U0) are all commit-range queries that never consult
// the index — measured under a partial GIT_INDEX_FILE, the diff still
// reported the same files (#243) — so today a leaked variable fails loudly
// rather than silently. That is a property of the current argv, not of the
// calls: the first index-consulting invocation added below (a `git diff`
// with no revision, `git status`, `git ls-files`) reads whichever index and
// repository the inherited variables name. Parent config pins such as
// GIT_CONFIG_GLOBAL and GIT_CONFIG_SYSTEM do not reach these children, so git
// reads the real global config as the pre-push path always has. Other global
// settings can still affect git, so the machine-parsed diffs below disable
// color and external diff helpers: either can hide every added line.
const sh = (cmd) =>
  execSync(cmd, { encoding: "utf8", env: scrubGitEnv() }).trim();

// ---------------------------------------------------------------- project gate
// One row per measured source dir beside `total`, because `total` averages them
// together: components/** and app/** are proven almost entirely by the e2e
// suite, and without their own floors they can rot behind lib/**'s much larger
// covered-line count (#184).
const inDir = (dir) => (sourcePath) => sourcePath.startsWith(`${dir}/`);

/**
 * How each gated metric is measured. Keyed off the exported list rather than
 * declared here, so dropping a metric is a refusal in one place instead of a
 * quietly shorter table (#316 review): `tests/unit/coverage-floors.test.ts`
 * asserts the floors file carries exactly `GATED_METRICS`, and this throws if
 * one of them has no measure.
 */
const MEASURE = { lines: linesPct, branches: branchesPct };
const METRICS = GATED_METRICS.map((key) => {
  const measure = MEASURE[key];
  if (measure === undefined) {
    throw new Error(
      `GATED_METRICS names ${key}, which scripts/coverage-gate.mjs cannot measure`,
    );
  }
  return { key, label: key, measure };
});

const floorFor = (scope, metric) => {
  const floor = floors[scope]?.[metric];
  if (typeof floor !== "number") {
    console.error(
      `\u2717 ${FLOORS} has no \`${scope}\`.${metric} floor. Every dir in ` +
        `SOURCE_DIRS needs one per metric: measure it from the merged ` +
        `report and add it.`,
    );
    process.exit(1);
  }
  return floor;
};

const scopes = [
  { label: "total", predicate: () => true },
  ...SOURCE_DIRS.map((dir) => ({
    label: `${dir}/**`,
    predicate: inDir(dir),
  })),
];

const projectChecks = METRICS.flatMap(({ key, label: metric, measure }) =>
  scopes.map(({ label, predicate }) => ({
    label,
    metric,
    pct: measure(files, predicate),
    floor: floorFor(label, key),
  })),
);

let projectFailed = false;

// The passing half of the range is three states, not one (#427, #428): `ok`,
// `no headroom` and `bump the floor`, decided and worded in
// scripts/coverage-common.mjs so the unit floor in vitest.config.mts names the
// same states in the same words (#442). `pass` is the only input to
// `projectFailed`, and it is handed to the state rather than recomputed, so
// the note can never disagree with the tick or the exit code.
const projectRows = projectChecks.map(({ label, metric, pct, floor }) => {
  const pass = pct >= floor;
  if (!pass) projectFailed = true;
  const note =
    FLOOR_NOTES[floorState(pct, floor, pass, MERGED_HEADROOM_POINTS)];
  return { label, metric, pct, floor, pass, note };
});

// ------------------------------------------------------------------ patch gate
const resolveBase = () => {
  const ref = process.env.GITHUB_BASE_REF
    ? `origin/${process.env.GITHUB_BASE_REF}`
    : process.argv[2] || "main";
  try {
    sh(`git rev-parse --verify --quiet ${ref}`);
    return ref;
  } catch {
    return null;
  }
};

const addedLines = (base, file) => {
  const diff = sh(
    `git diff --no-color --no-ext-diff -U0 ${base}...HEAD -- "${file}"`,
  );
  const lines = new Set();
  let next = 0;
  for (const line of diff.split("\n")) {
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (line.startsWith("+++")) continue;
    if (line.startsWith("+")) {
      lines.add(next);
      next += 1;
    }
    // -U0: no context lines, deletions don't advance the new-file counter.
  }
  return lines;
};

const base = resolveBase();
let patchFailed = false;
let patchPct = 100;
const patchFiles = [];
// The two reasons a changed file adds nothing to the patch figure, each with
// its own list and its own label. They used to share one list and one label,
// "no lcov record", so a file the report covered at 100% whose added lines
// were all JSX with no DA entry read as a file no suite had measured (#757).
// `label` heads the file list; `counted` follows a count in the note.
const PATCH_SKIP_REASONS = {
  unreported: {
    label: "not in the merged report",
    counted: "not in the merged report",
  },
  unmeasured: {
    label: "no executable new lines in the merged report",
    counted: "in the report with no executable new lines",
  },
};
const patchSkipped = { unreported: [], unmeasured: [] };
let patchNote = "";

if (!base) {
  patchNote =
    "Base ref unavailable, so the patch gate was skipped: fetch the base branch in CI.";
} else {
  const changed = sh(
    `git diff --no-color --no-ext-diff --name-only ${base}...HEAD`,
  )
    .split("\n")
    .map((p) => p.trim())
    .filter(Boolean)
    .filter((p) => /^(lib|app|components)\/.*\.(ts|tsx)$/.test(p))
    .filter(isMeasuredSource);

  let coveredTotal = 0;
  let measuredTotal = 0;
  for (const file of changed) {
    const record = files.get(file);
    const added = addedLines(base, file);
    if (added.size === 0) continue;
    if (!record) {
      // No lcov record: the file isn't in the merged report at all (e.g. a
      // type-only or never-imported edit). Skip it and say so.
      patchSkipped.unreported.push(file);
      continue;
    }
    let covered = 0;
    let measured = 0;
    for (const ln of added) {
      if (!record.da.has(ln)) continue; // non-executable added line (blank/comment)
      measured += 1;
      if (record.da.get(ln) > 0) covered += 1;
    }
    if (measured === 0) {
      // In the report, but every added line is one the report does not count
      // (JSX, types, blank lines). The file may well be covered: say which.
      patchSkipped.unmeasured.push(file);
      continue;
    }
    coveredTotal += covered;
    measuredTotal += measured;
    patchFiles.push({
      file,
      covered,
      measured,
      pct: Math.round((covered / measured) * 10000) / 100,
    });
  }

  if (measuredTotal > 0) {
    patchPct = Math.round((coveredTotal / measuredTotal) * 10000) / 100;
    patchFailed = patchPct < PATCH_TARGET;
  } else {
    // Say how many changed files were skipped and why, so a passing gate with
    // no patch table is not read as having measured the new lines (#757).
    const reasons = Object.entries(patchSkipped)
      .filter(([, list]) => list.length)
      .map(([reason, list]) => ({ count: list.length, reason }));
    const skippedCount = reasons.reduce((sum, { count }) => sum + count, 0);
    const why = reasons
      .map(
        ({ count, reason }) => `${count} ${PATCH_SKIP_REASONS[reason].counted}`,
      )
      .join(", ");
    patchNote =
      "No measured new lines in lib/app/components, so there is nothing to gate." +
      (skippedCount === 0
        ? ""
        : ` ${skippedCount === 1 ? "1 changed file was" : `${skippedCount} changed files were`} ` +
          `skipped (${why}), listed below.`);
  }
}

// --------------------------------------------------------------------- report
const pct = (n) => `${n.toFixed(2)}%`;
const mark = (ok) => (ok ? "\u2705" : "\u274c");

let md = `## Coverage gate ${MARKER}\n\n`;
// The metric is a column rather than a heading, because the numbers used to
// arrive unlabelled beside monocart's own line percentage from the same step
// and a reader had two figures and no way to tell what either measured
// (#309).
md += `### Project floors (merged report, from \`${LCOV}\`)\n\n`;
md += `| Scope | Metric | Measured | Floor | |\n|---|---|---|---|---|\n`;
for (const r of projectRows) {
  md += `| \`${r.label}\` | ${r.metric} | ${pct(r.pct)} | ${r.floor}% | ${mark(r.pass)} ${r.note} |\n`;
}
md += `\n### Patch coverage (new lines, target ${PATCH_TARGET}%)\n\n`;
if (patchNote) {
  md += `_${patchNote}_\n`;
} else {
  md += `| File | Covered / New | % |\n|---|---|---|\n`;
  for (const f of patchFiles) {
    md += `| \`${f.file}\` | ${f.covered} / ${f.measured} | ${pct(f.pct)} |\n`;
  }
  md += `| **overall** | ${""} | ${mark(!patchFailed)} **${pct(patchPct)}** |\n`;
}
for (const [reason, { label }] of Object.entries(PATCH_SKIP_REASONS)) {
  const skipped = patchSkipped[reason];
  if (skipped.length) {
    md += `\n_Skipped (${label}): ${skipped.map((f) => `\`${f}\``).join(", ")}_\n`;
  }
}

console.log(md);

if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
}

// ------------------------------------------------------- upsert the PR comment
const upsertPrComment = () => {
  if (process.env.GITHUB_EVENT_NAME !== "pull_request") return;
  // Fork PRs get a read-only token — can't comment; skip quietly.
  if (process.env.COVERAGE_PR_IS_FORK === "true") return;
  let prNumber = "";
  try {
    const event = JSON.parse(
      fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"),
    );
    if (event.pull_request?.head?.repo?.fork) return;
    prNumber = String(event.pull_request?.number || event.number || "");
  } catch {
    return;
  }
  if (!prNumber) return;
  const tmp = fs.mkdtempSync("/tmp/covgate-") + "/body.md";
  fs.writeFileSync(tmp, md);
  try {
    const existing = JSON.parse(
      execSync(
        `gh api repos/{owner}/{repo}/issues/${prNumber}/comments --paginate --jq '[.[] | {id, body}]' 2>/dev/null || echo "[]"`,
        { encoding: "utf8" },
      ) || "[]",
    );
    const prior = Array.isArray(existing)
      ? existing.find((c) => c.body?.includes(MARKER))
      : null;
    if (prior) {
      execSync(
        `gh api -X PATCH repos/{owner}/{repo}/issues/comments/${prior.id} -F body=@${tmp}`,
      );
    } else {
      execSync(`gh pr comment ${prNumber} --body-file ${tmp}`);
    }
  } catch (e) {
    console.warn(`(non-fatal) could not upsert PR comment: ${e.message}`);
  }
};
upsertPrComment();

// ------------------------------------------------------------------- exit code
if (projectFailed) {
  console.error("\u2717 Coverage gate failed: a project floor regressed.");
  process.exit(1);
}
if (patchFailed) {
  console.error(
    `\u2717 Coverage gate failed: patch coverage ${pct(patchPct)} < ${PATCH_TARGET}%.`,
  );
  process.exit(2);
}
console.log("\u2713 Coverage gate passed.");
