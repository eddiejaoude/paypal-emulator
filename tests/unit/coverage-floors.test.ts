/**
 * `scripts/coverage-gate.mjs` derives one project floor row per measured source
 * dir per METRIC, so `coverage-floors.json` must hold a `lines` and a
 * `branches` floor for `total` and for every dir in `SOURCE_DIRS`, plus
 * `unit`, which `vitest.config.mts` reads for the fast pre-commit run, and
 * `e2e`, which `scripts/coverage-e2e.mjs` reads for the e2e half alone. Both
 * are lines-only on purpose (see below).
 *
 * A dir added to `SOURCE_DIRS` without a floor (or a floor left behind after a
 * dir is dropped) is only visible after the ~6-minute merged coverage run,
 * where the gate exits 1. This catches both in the unit suite instead.
 *
 * `branchesPct` is held here too, because it is the number every branch floor
 * is compared against and its two decisions are not obvious from the name: an
 * outcome the run never reached counts as missed, and an empty population
 * answers 100.
 *
 * The last half runs the gate itself, over a synthetic merged report, for the
 * note beside each row: `ok`, `no headroom` and `bump the floor` are three
 * states of a passing row, and #427 is what the missing middle one cost. It
 * runs as a subprocess rather than an import because the script's exit code is
 * half of what is being asserted (the note must never change it), and because
 * the script does its work at module scope and exits.
 *
 * The same subprocess runs answer the copy rule the gate's output is held to:
 * `.husky/pre-push` makes this table and these refusals the only CI output
 * this repository has, so a dash in them is copy a person reads. FIVE printed
 * strings carried an em dash until #441: the two patch-section notes, both
 * halves of the unresolved-keys refusal, and the missing-floor refusal. Two of
 * the five were written as `\u2014` escapes rather than the literal character,
 * which is why a grep of the source undercounted them at three and why this
 * check runs the script and reads what it PRINTS instead. Each case below
 * builds the sandbox that reaches one of those strings, because a guard over
 * a line the harness never prints cannot fail.
 *
 * The unit floor (#442) is held in process instead: `enforceUnitFloor` does
 * no work at module scope, so its throw and the `process.exitCode` it sets
 * are observable directly from an import, with no coverage run and no
 * sandbox. Its note text comes from `FLOOR_NOTES`, the same object the gate
 * reads, so those cases pin that the unit line uses the shared wording
 * rather than restating it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  FLOOR_NOTES,
  GATED_METRICS,
  SOURCE_DIRS,
  branchesPct,
  enforceUnitFloor,
  parseLcov,
} from "../../scripts/coverage-common.mjs";
import {
  E2E_LCOV,
  E2E_MARGIN_POINTS,
  checkE2eFloor,
} from "../../scripts/coverage-e2e.mjs";
import { scrubGitEnv } from "../../scripts/git-env.mjs";
import { gitSandboxEnv, initSandboxRepo } from "../support/git-sandbox";
import floors from "../../coverage-floors.json" with { type: "json" };

const byScope: Record<
  string,
  { lines?: number; branches?: number } | undefined
> = floors;

/** The scopes the merged gate reads, which are the ones gated on both metrics. */
const MERGED_SCOPES = ["total", ...SOURCE_DIRS.map((dir) => `${dir}/**`)];

describe("coverage-floors.json", () => {
  it("holds exactly the scopes the gate and the two per-half floors read", () => {
    const expected = ["unit", "e2e", ...MERGED_SCOPES];
    expect(Object.keys(floors).toSorted()).toEqual(expected.toSorted());
  });

  it("states every floor as a whole percentage", () => {
    for (const [scope, entry] of Object.entries(byScope)) {
      for (const [metric, floor] of Object.entries(entry ?? {})) {
        // Floors are compared against a two-decimal percentage and are always
        // rounded DOWN to the integer, so the gate's "bump the floor" note
        // can fire after a scope gains a full point only when that integer
        // leaves enough headroom (see CONTRIBUTING, "Floors and the ratchet
        // rule").
        expect(
          Number.isInteger(floor),
          `${scope}.${metric} floor is not whole`,
        ).toBe(true);
        expect(floor).toBeGreaterThan(0);
        expect(floor).toBeLessThanOrEqual(100);
      }
    }
  });

  it("carries exactly the metrics the gate enforces, on every merged scope", () => {
    // The key SET, against the gate's own list. Asserting "has a branches
    // floor" instead let `branches` be dropped from the gate's metrics with
    // this test still green, the gate back to four rows and exit 0 (found in
    // review of #316). It also refuses a stray `functions` floor, which the
    // gate would ignore while reading as gated.
    for (const scope of MERGED_SCOPES) {
      expect(
        Object.keys(byScope[scope] ?? {}).toSorted(),
        `${scope} does not carry exactly the gated metrics`,
      ).toEqual([...GATED_METRICS].toSorted());
    }
  });

  it("leaves `unit` on lines alone", () => {
    // Not a preference: `vitest.config.mts`'s `onEnd` reads `unit.lines` and
    // nothing else, so any other key here would be a floor nobody enforces,
    // which is worse than no floor. The policy reason for not adding a unit
    // branch gate (a second way for the pre-commit inner loop to refuse a
    // commit) is on the issue and in CONTRIBUTING; this holds the mechanism.
    expect(byScope.unit?.lines).toBeTypeOf("number");
    expect(Object.keys(byScope.unit ?? {})).toEqual(["lines"]);
  });

  it("leaves `e2e` on lines alone", () => {
    // Same mechanism as `unit`: `scripts/coverage-e2e.mjs` reads `e2e.lines`
    // and nothing else, so a second key would read as gated and not be.
    expect(byScope.e2e?.lines).toBeTypeOf("number");
    expect(Object.keys(byScope.e2e ?? {})).toEqual(["lines"]);
  });
});

describe("branchesPct", () => {
  /** An lcov report of one file per entry, `taken` columns as given. */
  const report = (entries: Record<string, readonly string[]>) =>
    parseLcov(
      Object.entries(entries)
        .map(
          ([path, taken]) =>
            `SF:${path}\nDA:1,1\n` +
            taken
              .map((value, index) => `BRDA:1,0,${index},${value}`)
              .join("\n") +
            "\nend_of_record",
        )
        .join("\n") + "\n",
    );

  it("counts one outcome per BRDA record, hit only when it was taken", () => {
    expect(branchesPct(report({ "lib/a.ts": ["3", "0", "1", "0"] }))).toBe(50);
  });

  it("counts an outcome the run never reached as missed, not as absent", () => {
    // `-` is the lcov format's "never evaluated", written by geninfo; the
    // istanbul writer this repository's reports come from emits `0` for the
    // same fact, so both spellings have to count as missed. Skipping `-`
    // would report a file with no tests at all as fully covered, which is the
    // one answer a floor must never accept.
    expect(branchesPct(report({ "lib/a.ts": ["-", "-", "-", "-"] }))).toBe(0);
    expect(branchesPct(report({ "lib/a.ts": ["1", "-"] }))).toBe(50);
  });

  it("answers 100 for a population with no branches", () => {
    // Mirrors linesPct: a scope with no branches has none to miss, and a
    // floor is a minimum. The alternative reads as a total regression the
    // moment a scope's last conditional is deleted.
    expect(branchesPct(report({ "lib/a.ts": [] }))).toBe(100);
    expect(branchesPct(parseLcov(""))).toBe(100);
  });

  it("scopes to the predicate, which is what makes per-dir floors possible", () => {
    const files = report({
      "lib/a.ts": ["1", "1"],
      "app/b.tsx": ["0", "0"],
    });

    expect(branchesPct(files, (path) => path.startsWith("lib/"))).toBe(100);
    expect(branchesPct(files, (path) => path.startsWith("app/"))).toBe(0);
    expect(branchesPct(files)).toBe(50);
  });
});

const ROOT = resolve(__dirname, "../..");

/** A coverage figure exactly as a report states it: `hit` covered of `of`. */
type Fraction = { hit: number; of: number };

/** A file's two figures in the synthetic report. */
type Measured = { lines: Fraction; branches: Fraction };

/**
 * The floors the synthetic report is measured against. `lib/**` branches is
 * 77, the real floor #399 ratcheted to and the one #427 was refused by, so the
 * arithmetic under test runs on the numbers that produced the defect.
 */
const SANDBOX_FLOORS = {
  unit: { lines: 93 },
  // Above every figure the synthetic report measures, so the gate refusing a
  // case would be the first sign it had started reading the e2e half's floor.
  e2e: { lines: 100 },
  total: { lines: 90, branches: 70 },
  "lib/**": { lines: 96, branches: 77 },
  "app/**": { lines: 91, branches: 69 },
  "components/**": { lines: 93, branches: 75 },
};

/** The floor every case moves `lib/**` branches around. */
const LIB_BRANCH_FLOOR = SANDBOX_FLOORS["lib/**"].branches;

/**
 * Every figure the cases do not move, parked between 0.25 and 1.00 points
 * clear of its floor: each of those rows reads `ok` and passes in every case,
 * so the row under test is the only one that can change a note or the exit
 * code.
 */
const UNMOVED: Record<string, Measured> = {
  "app/a.ts": {
    lines: { hit: 183, of: 200 },
    branches: { hit: 139, of: 200 },
  },
  "components/a.tsx": {
    lines: { hit: 187, of: 200 },
    branches: { hit: 151, of: 200 },
  },
};

/** `lib/**` lines, likewise parked: 96.50% against a floor of 96. */
const LIB_LINES: Fraction = { hit: 193, of: 200 };

/**
 * Git's variables are scrubbed because `.husky/pre-push` runs this suite and
 * git exports an absolute `GIT_DIR` to a hook in a linked worktree. The gate
 * now protects its own git children, while this environment protects the
 * sandbox setup calls and the direct poison probe below. The four GitHub
 * variables go for the same reason on the other side: they decide whether the
 * gate appends to a step summary, which base ref it resolves, and whether it
 * reaches for `gh` to upsert a PR comment, and a unit run must do none of that.
 * `undefined` unsets a key rather than emptying it, which is how node builds a
 * child's environment.
 */
const CHILD_ENV: NodeJS.ProcessEnv = {
  ...gitSandboxEnv(),
  GITHUB_STEP_SUMMARY: undefined,
  GITHUB_EVENT_NAME: undefined,
  GITHUB_EVENT_PATH: undefined,
  GITHUB_BASE_REF: undefined,
};

/** One lcov record: the first `hit` of `of` lines and branch outcomes taken. */
function record(path: string, { lines, branches }: Measured): string {
  return [
    `SF:${path}`,
    ...Array.from(
      { length: lines.of },
      (_, index) => `DA:${index + 1},${index < lines.hit ? 1 : 0}`,
    ),
    ...Array.from(
      { length: branches.of },
      (_, index) => `BRDA:${index + 1},0,0,${index < branches.hit ? 1 : 0}`,
    ),
    "end_of_record",
  ].join("\n");
}

/** What the gate printed and what it exited with. */
type GateRun = { status: number | null; stdout: string; stderr: string };

/** One project-floors row, as the table states it. */
type Row = { measured: string; note: string };

let sandbox: string;

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "coverage-gate-"));
});

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

/**
 * What a run's sandbox is, beyond the passing default. Every field moves the
 * sandbox or the gate's environment rather than the gate itself, because the
 * point of running the script as a subprocess is that each refusal is reached
 * the way a developer reaches it. `env` and `globalGitConfig` are the
 * run-side fields: `gateIn` reads them for the gate subprocess. Every other
 * field shapes the directory `gateSandbox` builds, so a new option belongs to
 * whichever of the two halves it changes.
 */
type GateOptions = {
  /** `lib/**` branches, the figure the note-boundary cases move. */
  branches?: Fraction;
  /** Written instead of `SANDBOX_FLOORS`, for the missing-floor refusal. */
  floors?: Record<string, Record<string, number>>;
  /**
   * Report keys written into the lcov and deliberately NOT created on disk,
   * which is the phantom the gate refuses (#223).
   */
  phantom?: readonly string[];
  /**
   * Make the sandbox a git repository with one commit, so `main` resolves and
   * the patch half actually runs. Without it `resolveBase` answers null and
   * every run takes the skipped-note branch.
   */
  git?: boolean;
  /** Extra environment merged over CHILD_ENV for the gate subprocess. */
  env?: Record<string, string>;
  /** Contents of the global config git finds through a synthetic HOME. */
  globalGitConfig?: string;
  /** Tracked files written after the base commit, in one commit. */
  patches?: readonly { path: string; contents: string }[];
  /**
   * Records added to the report beside the passing default, each written to
   * disk too so the phantom-key refusal stays out of the way.
   */
  report?: Record<string, Measured>;
};

/** `lib/**` branches a full point clear of its floor: every row passes, `ok`. */
const PASSING_BRANCHES: Fraction = { hit: 7800, of: 10000 };

/** The gate, run over a synthetic report in a sandbox `options` describes. */
function runGate(options: GateOptions = {}): GateRun {
  return gateIn(gateSandbox(options), options);
}

/**
 * The sandbox `options` describes, built and committed but not yet gated.
 * Apart from {@link runGate}, only a case that gates one sandbox twice needs
 * it, so the second run reads the same repository rather than paying for a
 * second build.
 */
function gateSandbox(options: GateOptions = {}): string {
  const dir = mkdtempSync(join(sandbox, "run-"));
  const phantom = options.phantom ?? [];
  const files: Record<string, Measured> = {
    "lib/a.ts": {
      lines: LIB_LINES,
      branches: options.branches ?? PASSING_BRANCHES,
    },
    ...UNMOVED,
    ...Object.fromEntries(
      phantom.map((path) => [
        path,
        { lines: { hit: 10, of: 10 }, branches: { hit: 10, of: 10 } },
      ]),
    ),
    ...options.report,
  };
  mkdirSync(join(dir, "coverage", "merged"), { recursive: true });
  for (const path of Object.keys(files)) {
    // The gate refuses a measured key that names no file on disk (#223), so
    // every path in the report is a real file in the sandbox unless the case
    // is the one asking for that refusal.
    if (phantom.includes(path)) continue;
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    writeFileSync(join(dir, path), "export const measured = true;\n");
  }
  writeFileSync(
    join(dir, "coverage-floors.json"),
    `${JSON.stringify(options.floors ?? SANDBOX_FLOORS, null, 2)}\n`,
  );
  writeFileSync(
    join(dir, "coverage", "merged", "lcov.info"),
    `${Object.entries(files)
      .map(([path, measured]) => record(path, measured))
      .join("\n")}\n`,
  );
  if (options.git) {
    // Through the support helper, never a bare `git init`: it probes first, so
    // a sandbox can never re-initialise the worktree running the suite (#233).
    initSandboxRepo(dir, CHILD_ENV);
    const git = (...args: string[]) => {
      const done = spawnSync("git", args, {
        cwd: dir,
        env: CHILD_ENV,
        encoding: "utf8",
      });
      if (done.status !== 0)
        throw new Error(`git ${args.join(" ")} failed: ${done.stderr}`);
    };
    git("add", "--all");
    git("commit", "--quiet", "-m", "base");
    if (options.patches?.length) {
      git("switch", "--quiet", "-c", "topic");
      for (const { path, contents } of options.patches) {
        mkdirSync(join(dir, dirname(path)), { recursive: true });
        writeFileSync(join(dir, path), contents);
      }
      git("add", "--all");
      git("commit", "--quiet", "-m", "patch");
    }
  }
  return dir;
}

/** One run of the gate in `dir`, under CHILD_ENV plus what `options` adds. */
function gateIn(
  dir: string,
  options: Pick<GateOptions, "env" | "globalGitConfig"> = {},
): GateRun {
  const env: NodeJS.ProcessEnv = { ...CHILD_ENV, ...options.env };
  if (options.globalGitConfig !== undefined) {
    const home = mkdtempSync(join(sandbox, "home-"));
    writeFileSync(join(home, ".gitconfig"), options.globalGitConfig);
    env.HOME = home;
  }
  const run = spawnSync("node", [join(ROOT, "scripts", "coverage-gate.mjs")], {
    cwd: dir,
    env,
    encoding: "utf8",
  });
  return {
    status: run.status,
    stdout: run.stdout ?? "",
    stderr: run.stderr ?? "",
  };
}

/**
 * The row for one scope and metric, with the tick stripped off the note. Cells
 * of `| \`scope\` | metric | measured | floor | mark note |`, so the figure is
 * at 3 and the note at 5.
 */
function rowOf(stdout: string, scope: string, metric: string): Row {
  const line = stdout
    .split("\n")
    .find((candidate) => candidate.startsWith(`| \`${scope}\` | ${metric} |`));
  if (line === undefined)
    throw new Error(`the gate printed no ${scope} ${metric} row:\n${stdout}`);
  const cells = line.split("|").map((cell) => cell.trim());
  return {
    measured: cells[3] ?? "",
    note: (cells[5] ?? "").replace(/^[\u2705\u274c]\s*/, ""),
  };
}

/** `<scope> <metric>` of every row the gate marked as failing. */
function refusedRows(stdout: string): string[] {
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("| `") && line.includes("\u274c"))
    .map((line) => {
      const cells = line.split("|").map((cell) => cell.trim());
      return `${(cells[1] ?? "").replaceAll("`", "")} ${cells[2] ?? ""}`;
    });
}

/** One boundary of the note, and the whole answer the gate gives at it. */
type Case = {
  /** Where this row sits relative to its floor, for the title. */
  boundary: string;
  /** `lib/**` branches, as a fraction so the percentage is not asserted twice. */
  branches: Fraction;
  /** The figure that fraction prints as, which is the Measured cell. */
  printed: string;
  note: string;
  /** Rows marked as failing, which is what decides the exit code. */
  refused: readonly string[];
  status: number;
};

const NO_HEADROOM = "no headroom for the next merge, add tests";

const CASES: readonly Case[] = [
  {
    boundary: `exactly on the floor (${LIB_BRANCH_FLOOR}.00, the #423 row)`,
    branches: { hit: 7700, of: 10000 },
    printed: "77.00%",
    note: NO_HEADROOM,
    refused: [],
    status: 0,
  },
  {
    boundary: "floor + 0.24, the last row inside the headroom threshold",
    branches: { hit: 7724, of: 10000 },
    printed: "77.24%",
    note: NO_HEADROOM,
    refused: [],
    status: 0,
  },
  {
    boundary:
      "floor + 0.25, the first row clear of the headroom threshold, which is " +
      "where `<` and `<=` part company",
    branches: { hit: 7725, of: 10000 },
    printed: "77.25%",
    note: "ok",
    refused: [],
    status: 0,
  },
  {
    boundary: "floor + 1.00, with no higher safe integer floor to take",
    branches: { hit: 7800, of: 10000 },
    printed: "78.00%",
    note: "ok",
    refused: [],
    status: 0,
  },
  {
    boundary: "floor + 1.01, one hundredth past it but an unsafe integer bump",
    branches: { hit: 7801, of: 10000 },
    printed: "78.01%",
    note: "ok",
    refused: [],
    status: 0,
  },
  {
    boundary:
      "floor + 1.24, the last row whose next integer is inside the headroom threshold",
    branches: { hit: 7824, of: 10000 },
    printed: "78.24%",
    note: "ok",
    refused: [],
    status: 0,
  },
  {
    boundary:
      "floor + 1.25, the first row whose next integer clears the headroom threshold",
    branches: { hit: 7825, of: 10000 },
    printed: "78.25%",
    note: "bump the floor",
    refused: [],
    status: 0,
  },
  {
    boundary:
      "floor + 2.10, whose next integer is unsafe but prior integer is safe",
    branches: { hit: 7910, of: 10000 },
    printed: "79.10%",
    note: "bump the floor",
    refused: [],
    status: 0,
  },
  {
    boundary: "below the floor (9040 of 11744, the `e6a5672` row)",
    branches: { hit: 9040, of: 11744 },
    printed: "76.98%",
    note: "below floor, add tests",
    refused: ["lib/** branches"],
    status: 1,
  },
];

describe("the project-floors note", () => {
  for (const expected of CASES) {
    it(`reads "${expected.note}" for lib/** branches ${expected.boundary}`, () => {
      const run = runGate({ branches: expected.branches });
      const row = rowOf(run.stdout, "lib/**", "branches");

      expect(row.measured, run.stdout).toBe(expected.printed);
      expect(row.note, run.stdout).toBe(expected.note);
      // Beside the note, always: the note is advisory, so the only thing that
      // may move an exit code is a row below its floor. A `no headroom` row
      // exiting 1 would refuse `main` for a floor somebody set correctly,
      // which is the option this issue chose against (#428).
      expect(refusedRows(run.stdout), run.stdout).toEqual([
        ...expected.refused,
      ]);
      expect(run.status, run.stderr).toBe(expected.status);
    });
  }
});

/**
 * `components/b.tsx` is in the report with a DA entry on line 1 only, the
 * shape the merged report gives a TSX file whose JSX it does not count, and
 * the patch adds lines 2 and 3 to it: the file is covered, none of its new
 * lines is executable. `lib/types.ts` is new and in no report at all. These
 * are the two files #757 found printed under one label, "no lcov record".
 */
const UNMEASURED = "components/b.tsx";
const UNREPORTED = "lib/types.ts";
const SKIPPED_PATCHES = [
  {
    path: UNMEASURED,
    contents:
      "export const measured = true;\n" +
      "export const View = () => (\n" +
      "  <p>new</p>);\n",
  },
  { path: UNREPORTED, contents: "export type Added = string;\n" },
];
const UNMEASURED_RECORD: Record<string, Measured> = {
  [UNMEASURED]: { lines: { hit: 1, of: 1 }, branches: { hit: 0, of: 0 } },
};

/** An em dash or an en dash, the two the Voice rule forbids in copy. */
const DASH = /[\u2014\u2013]/;

/**
 * One printed string the copy rule is checked over, and the sandbox that
 * reaches it. `reaches` is asserted BEFORE the dash count, because a case
 * whose string was never printed passes the dash count over an output that
 * does not contain it: the first version of this check ran every case in a
 * non-git temp directory, so four of the five strings were unreachable and a
 * dash put back in any of them stayed green (found in review of #464).
 *
 * Each `reaches` is data the case itself put into the sandbox, or the field
 * the message has to name to be useful, never the wording around it: any
 * dash-free rewrite of these sentences still passes.
 */
type CopyCase = {
  /** The path through the gate, for the title. */
  surface: string;
  /**
   * The branch of `scripts/coverage-gate.mjs` that prints the string, named
   * rather than numbered: a line number in here would point at the wrong code
   * the day anything above it in that file moves, and no test would say so.
   */
  source: string;
  /** The sandbox that reaches it. */
  options: GateOptions;
  status: number;
  reaches: RegExp;
};

const COPY_CASES: readonly CopyCase[] = [
  {
    surface:
      "the patch note when the project floors pass and the base ref is missing",
    source: "the !base note in the patch gate",
    options: {},
    status: 0,
    // The italic note the patch section prints instead of a table, naming the
    // ref it could not resolve.
    reaches: /^_.*base ref.*_$/im,
  },
  {
    surface:
      "the patch note when the base resolves and no measured line changed",
    source: "the measuredTotal === 0 note in the patch gate",
    // One commit in a sandbox repository, so `main` resolves and the patch
    // half runs: the diff against it is empty, which is the branch every
    // scripts-only or docs-only push takes.
    options: { git: true },
    status: 0,
    reaches: /^_.*lib\/app\/components.*_$/im,
  },
  {
    surface: "the unresolved-keys refusal when a report key names no file",
    source: "the unresolved.length refusal",
    options: { phantom: ["lib/phantom.ts"] },
    status: 1,
    // The key the case injected, listed back by the refusal.
    reaches: /lib\/phantom\.ts/,
  },
  {
    surface: "the missing-floor refusal when a measured scope has no floor",
    source: "floorFor",
    options: {
      floors: {
        unit: { lines: 93 },
        total: SANDBOX_FLOORS.total,
        "lib/**": SANDBOX_FLOORS["lib/**"],
        "app/**": SANDBOX_FLOORS["app/**"],
      },
    },
    status: 1,
    // The scope and metric whose floor was left out, named back.
    reaches: /`components\/\*\*`\.lines/,
  },
  {
    surface: "the project-floors refusal when a row is below its floor",
    source: "the projectRows note (FLOOR_NOTES.below) and the exit-code footer",
    options: { branches: { hit: 9040, of: 11744 } },
    status: 1,
    // The refused row itself, marked and measured.
    reaches: /\| `lib\/\*\*` \| branches \| 76\.98% \| 77% \| \u274c/,
  },
  {
    surface:
      "the patch note and skip labels when every changed file is skipped",
    source:
      "the measuredTotal === 0 note's skipped count and the PATCH_SKIP_REASONS labels",
    // One file skipped for each reason (#757), so the note carries its count
    // clause and both `_Skipped (...)_` labels print.
    options: { git: true, report: UNMEASURED_RECORD, patches: SKIPPED_PATCHES },
    status: 0,
    // The skipped count the sandbox produces, and each skipped file named
    // back under a label, in any order.
    reaches:
      /^(?=[\s\S]*^_.*nothing to gate\. 2\b.*_$)(?=[\s\S]*^_Skipped \(.+\): `components\/b\.tsx`_$)(?=[\s\S]*^_Skipped \(.+\): `lib\/types\.ts`_$)/m,
  },
];

describe("the gate's printed copy", () => {
  for (const expected of COPY_CASES) {
    it(`carries no em dash or en dash in ${expected.surface}`, () => {
      const run = runGate(expected.options);
      const printed = `${run.stdout}${run.stderr}`;

      expect(run.status, printed).toBe(expected.status);
      expect(
        printed,
        `${expected.source} printed nothing, so this case would count dashes over an output that cannot carry them`,
      ).toMatch(expected.reaches);
      // The whole line is expected rather than the character, so a failure
      // names the string to fix.
      expect(printed.split("\n").filter((line) => DASH.test(line))).toEqual([]);
    });
  }
});

/** One figure the unit floor is handed, and everything it does with it. */
type UnitCase = {
  /** Where this figure sits relative to the floor, for the title. */
  boundary: string;
  pct: number;
  /**
   * What its stdout line must carry, or null for no line at all (`ok`). The
   * note itself comes from FLOOR_NOTES, which is the gate's wording: the
   * cases above pin that text, these pin that the unit line uses it.
   */
  printed: readonly string[] | null;
  /** The error the refusal throws, which is what fails the coverage run. */
  thrown: string | null;
  exitCode: number | undefined;
};

/** The real unit floor at the time of #442, so the arithmetic runs on it. */
const UNIT_FLOOR = 94;

const UNIT_CASES: readonly UnitCase[] = [
  {
    boundary: "exactly on the floor, the ratchet #442 exists to name",
    pct: 94,
    printed: ["0.00 points above the floor 94%", FLOOR_NOTES.noHeadroom],
    thrown: null,
    exitCode: undefined,
  },
  {
    boundary: "floor + 0.10, a figure with a trailing zero",
    pct: 94.1,
    // `linesPct` hands this over as 94.1; the line prints it with two
    // decimals, like the headroom beside it and the gate's table.
    printed: [
      "Unit line coverage 94.10% is 0.10 points above the floor 94%",
      FLOOR_NOTES.noHeadroom,
    ],
    thrown: null,
    exitCode: undefined,
  },
  {
    boundary: "floor + 0.24, the last figure inside the band",
    pct: 94.24,
    printed: ["0.24 points above the floor 94%", FLOOR_NOTES.noHeadroom],
    thrown: null,
    exitCode: undefined,
  },
  {
    // Main measured 94.57 at ec29e868, between this row and the 95.24 one,
    // so today's suite takes this same silent path.
    boundary: "floor + 0.25, the first figure clear of the band",
    pct: 94.25,
    printed: null,
    thrown: null,
    exitCode: undefined,
  },
  {
    boundary: "floor + 1.24, whose next integer would sit inside the band",
    pct: 95.24,
    printed: null,
    thrown: null,
    exitCode: undefined,
  },
  {
    boundary: "floor + 1.25, the first figure whose next integer clears it",
    pct: 95.25,
    printed: [`${FLOOR_NOTES.bump} to 95 in coverage-floors.json (unit.lines)`],
    thrown: null,
    exitCode: undefined,
  },
  {
    boundary: "floor + 2.10, which names the integer below its own",
    pct: 96.1,
    printed: [
      "Unit line coverage 96.10% clears the floor 94%",
      `${FLOOR_NOTES.bump} to 95 in coverage-floors.json (unit.lines)`,
    ],
    thrown: null,
    exitCode: undefined,
  },
  {
    boundary: "one hundredth below the floor, the only refusal",
    pct: 93.99,
    printed: null,
    thrown: "unit coverage 93.99% < floor 94%",
    exitCode: 1,
  },
];

describe("the unit floor (#442)", () => {
  for (const expected of UNIT_CASES) {
    it(`at ${expected.pct}%, ${expected.boundary}`, () => {
      const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
      const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
      const before = process.exitCode;
      process.exitCode = undefined;
      let thrown: string | null = null;
      let exitCode: typeof process.exitCode;
      try {
        try {
          enforceUnitFloor(expected.pct, UNIT_FLOOR);
        } catch (error) {
          thrown = error instanceof Error ? error.message : String(error);
        }
        exitCode = process.exitCode;
      } finally {
        process.exitCode = before;
      }
      const printed = stdout.mock.calls.flat().join("\n");
      const refusal = stderr.mock.calls.flat().join("\n");
      stdout.mockRestore();
      stderr.mockRestore();

      // The pair this issue may not move for any input: only a figure below
      // the floor sets the exit code or throws, and the advisory lines
      // never do, so no headroom note can refuse a commit.
      expect(thrown).toBe(expected.thrown);
      expect(exitCode).toBe(expected.exitCode);
      expect(refusal === "", refusal).toBe(expected.thrown === null);
      // The refusal is copy too: the below-floor line a failing
      // `npm run test:unit` prints, held to the same rule (#460).
      expect(refusal).not.toMatch(DASH);

      if (expected.printed === null) {
        expect(printed).toBe("");
      } else {
        for (const part of expected.printed) expect(printed).toContain(part);
        // Copy a developer reads at the end of every `npm run test:unit`,
        // held to the same rule as the gate's table.
        expect(printed).not.toMatch(DASH);
      }
    });
  }
});

/**
 * The e2e half's own floor (#1007), held in process like the unit one:
 * `checkE2eFloor` returns its verdict and `main` only prints it and exits, so
 * the boundary is observable without a coverage run.
 */
const E2E_FLOOR = 80;

/** The e2e half's report as `parseLcov` hands it over: `hit` of 10000 lines. */
const e2eReport = (hit: number) =>
  parseLcov(
    `${record("app/a.ts", {
      lines: { hit, of: 10000 },
      branches: { hit: 0, of: 0 },
    })}\n`,
  );

/** Where the margin rule says the floor may move: this many points clear. */
const MARGIN_HIT = (E2E_FLOOR + E2E_MARGIN_POINTS) * 100;

describe("the e2e floor (#1007)", () => {
  it.each<[string, number, boolean, readonly string[], readonly string[]]>([
    [
      "passes exactly on the floor",
      E2E_FLOOR * 100,
      true,
      [
        `\u2713 The e2e half measured 80.00% lines in ${E2E_LCOV}`,
        "0.00 points clear of its floor of 80% (e2e.lines)",
      ],
      ["may be raised"],
    ],
    [
      "refuses one hundredth under the floor, naming the half, the figure and the floor",
      E2E_FLOOR * 100 - 1,
      false,
      [
        `\u2717 The e2e half measured 79.99% lines in ${E2E_LCOV}`,
        "under its floor of 80% (e2e.lines in coverage-floors.json) by 0.01 points",
      ],
      [],
    ],
    [
      "stays quiet one hundredth short of a whole point above the margin",
      MARGIN_HIT + 99,
      true,
      ["\u2713 The e2e half measured 85.99% lines", "5.99 points clear"],
      ["may be raised"],
    ],
    [
      "names the raise once the margin leaves room for the next integer",
      MARGIN_HIT + 100,
      true,
      [
        "\u2191 The e2e half measured 86.00% lines",
        "the floor may be raised to 81 in coverage-floors.json",
      ],
      [],
    ],
  ])("%s", (_boundary, hit, pass, printed, absent) => {
    const verdict = checkE2eFloor(e2eReport(hit), E2E_FLOOR);
    expect(verdict.pass).toBe(pass);
    for (const part of printed) expect(verdict.message).toContain(part);
    for (const part of absent) expect(verdict.message).not.toContain(part);
    // The last line of `npm run test:e2e:coverage`, and so of the pre-push
    // gate's e2e step: copy a developer reads.
    expect(verdict.message).not.toMatch(DASH);
  });

  it("refuses a report with no line records rather than reading it as 100%", () => {
    const verdict = checkE2eFloor(parseLcov(""), E2E_FLOOR);
    expect(verdict.pass).toBe(false);
    expect(verdict.message).toContain(`${E2E_LCOV} carries no line records`);
    expect(verdict.message).not.toMatch(DASH);
  });

  it("refuses a floors file with no `e2e`.lines rather than skipping the check", () => {
    const verdict = checkE2eFloor(e2eReport(E2E_FLOOR * 100), undefined);
    expect(verdict.pass).toBe(false);
    expect(verdict.message).toContain("has no `e2e`.lines floor");
    expect(verdict.message).not.toMatch(DASH);
  });

  it("is not read by the merged gate, so the 0.25 point ratchet never touches it", () => {
    // SANDBOX_FLOORS carries an e2e floor of 100, above every figure the
    // synthetic report measures: a gate that read it would refuse.
    const run = runGate();
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).not.toContain("| `e2e`");
  });
});

describe("the gate's git environment (#243)", () => {
  it.each<[string, NodeJS.ProcessEnv, NodeJS.ProcessEnv]>([
    [
      "keeps a neighboring GITHUB_* variable",
      { NODE_ENV: "test", GITHUB_TOKEN: "keep" },
      { NODE_ENV: "test", GITHUB_TOKEN: "keep" },
    ],
    [
      "removes the bare GIT_ boundary",
      { NODE_ENV: "test", GIT_: "remove" },
      { NODE_ENV: "test" },
    ],
    [
      "does not mutate its input",
      { NODE_ENV: "test", GIT_DIR: "remove", PATH: "keep" },
      { NODE_ENV: "test", PATH: "keep" },
    ],
  ])("scrubGitEnv %s", (_boundary, input, expected) => {
    const original = { ...input };

    expect(scrubGitEnv(input)).toEqual(expected);
    expect(input).toEqual(original);
  });

  it.each([
    ["color.diff=always", "[color]\n\tdiff = always\n"],
    ["diff.external", "[diff]\n\texternal = /usr/bin/true\n"],
  ])("counts added lines when global config sets %s", (_setting, config) => {
    const run = runGate({
      git: true,
      globalGitConfig: config,
      patches: [
        {
          path: "lib/a.ts",
          contents:
            "export const measured = true;\n" +
            "export const one = 1;\n" +
            "export const two = 2;\n" +
            "export const three = 3;\n" +
            "export const four = 4;\n",
        },
      ],
    });

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("| `lib/a.ts` | 4 / 4 | 100.00% |");
    expect(run.stdout).not.toContain("nothing to gate");
  });

  describe("an inherited GIT_DIR", () => {
    // Built once here rather than in the test (#942). Measured under load,
    // the foreign gitdir, two sandbox builds and two gate subprocesses ran
    // past the 5 s test budget, the gate subprocesses being three quarters
    // of it. What is left in the test is the probe and one gate run, the
    // work every other case in this file does; the fixtures and the control
    // run under vitest's own hook budget.
    let foreign: string;
    let repo: string;
    let control: GateRun;

    beforeAll(() => {
      // The fault, seeded the way a linked worktree's hook leaks it: GIT_DIR
      // naming a repository that is not the sandbox's. The foreign gitdir is
      // built so `main` resolves but HEAD does not, so any call redirected
      // to it dies on the ambiguous-argument fatal rather than quietly
      // reading a different repository.
      foreign = mkdtempSync(join(sandbox, "foreign-"));
      initSandboxRepo(foreign, CHILD_ENV);
      for (const args of [
        ["commit", "--quiet", "--allow-empty", "-m", "foreign"],
        ["symbolic-ref", "HEAD", "refs/heads/defunct"],
      ]) {
        const done = spawnSync("git", args, {
          cwd: foreign,
          env: CHILD_ENV,
          encoding: "utf8",
        });
        if (done.status !== 0)
          throw new Error(`git ${args.join(" ")} failed: ${done.stderr}`);
      }

      // The normal-environment control, in the one sandbox repository the
      // seeded run below reads too, so the two differ in GIT_DIR alone.
      repo = gateSandbox({ git: true });
      control = gateIn(repo);
    });

    it("is ignored, and the gate answers the same as the control without one", () => {
      const leaked = { GIT_DIR: join(foreign, ".git") };

      // The poison is real, proven on the gate's own argv before the gate
      // runs: without this probe a green run could mean the variable never
      // reached git rather than that it was ignored.
      const probe = spawnSync("git", ["diff", "--name-only", "main...HEAD"], {
        cwd: sandbox,
        env: { ...CHILD_ENV, ...leaked },
        encoding: "utf8",
      });
      expect(probe.status).not.toBe(0);
      expect(probe.stderr).toContain("ambiguous argument");

      // The seeded run: the scrubbed gate resolves `main` in the sandbox
      // repository, so it reaches the patch gate and prints the
      // nothing-changed note, exactly as the control did.
      const run = gateIn(repo, { env: leaked });

      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("nothing to gate");
      expect(control.status, control.stderr).toBe(0);
      expect(control.stdout).toContain("nothing to gate");
      expect(run.stdout).toBe(control.stdout);
    });
  });
});

/** Each skipped file, keyed to the label of the `_Skipped (label): …_` line naming it. */
function skippedLabels(stdout: string): Map<string, string> {
  const labels = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const skipped = line.match(/^_Skipped \((.+?)\): (.+)_$/);
    if (!skipped) continue;
    for (const file of (skipped[2] ?? "").matchAll(/`([^`]+)`/g)) {
      labels.set(file[1] ?? "", skipped[1] ?? "");
    }
  }
  return labels;
}

describe("the patch section's skipped files (#757)", () => {
  it.each([
    {
      boundary:
        "with no measured new line, so the note stands in for the table",
      patches: SKIPPED_PATCHES,
      table: false,
    },
    {
      boundary: "beside a measured file, so the table prints",
      patches: [
        ...SKIPPED_PATCHES,
        {
          path: "lib/a.ts",
          contents:
            "export const measured = true;\nexport const one = 1;\nexport const two = 2;\n",
        },
      ],
      table: true,
    },
  ])(
    "labels a covered file with no executable new line apart from an unreported one, $boundary",
    ({ patches, table }) => {
      const run = runGate({ git: true, report: UNMEASURED_RECORD, patches });
      const labels = skippedLabels(run.stdout);

      expect(run.status, run.stderr).toBe(0);
      expect([...labels.keys()].toSorted(), run.stdout).toEqual(
        [UNMEASURED, UNREPORTED].toSorted(),
      );
      // The defect itself: one label for both reasons.
      expect(labels.get(UNMEASURED)).not.toBe(labels.get(UNREPORTED));
      // The file with no record is still named as missing from the report, and
      // the one with a record is not.
      expect(labels.get(UNREPORTED)).toMatch(/not in the merged report/);
      expect(labels.get(UNMEASURED)).not.toMatch(/not in/);
      expect(run.stdout.includes("| `lib/a.ts` | 2 / 2 | 100.00% |")).toBe(
        table,
      );
      // With no table, the note says how many changed files went uncounted, so
      // an empty patch section is not read as having measured them.
      const note = run.stdout
        .split("\n")
        .find((line) => line.includes("nothing to gate"));
      if (table) expect(note).toBeUndefined();
      else expect(note).toMatch(/\b2 changed files\b.*\b1 .*\b1 /);
    },
  );

  it("counts one skipped file in the singular", () => {
    const run = runGate({
      git: true,
      report: UNMEASURED_RECORD,
      patches: SKIPPED_PATCHES.filter(({ path }) => path === UNMEASURED),
    });

    expect(run.status, run.stderr).toBe(0);
    expect([...skippedLabels(run.stdout).keys()]).toEqual([UNMEASURED]);
    expect(run.stdout).toMatch(/nothing to gate\. 1 changed file was skipped/);
  });
});
