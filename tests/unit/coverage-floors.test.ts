/**
 * `scripts/coverage-gate.mjs` derives one project floor row per measured source
 * dir per METRIC, so `coverage-floors.json` must hold a `lines` and a
 * `branches` floor for `total` and for every dir in `SOURCE_DIRS` — plus
 * `unit`, which `vitest.config.ts` reads for the fast pre-commit run and which
 * is lines-only on purpose (see below).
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
 * The same subprocess run answers the copy rule the gate's output is held to:
 * `.husky/pre-push` makes this table the only CI output this repository has,
 * so a dash in it is copy a person reads. Three strings carried one until
 * #441, having survived #337's sweep because nothing checked them.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  GATED_METRICS,
  SOURCE_DIRS,
  branchesPct,
  parseLcov,
} from "../../scripts/coverage-common.mjs";
import { gitSandboxEnv } from "../support/git-sandbox";
import floors from "../../coverage-floors.json" with { type: "json" };

const byScope: Record<
  string,
  { lines?: number; branches?: number } | undefined
> = floors;

/** The scopes the merged gate reads, which are the ones gated on both metrics. */
const MERGED_SCOPES = ["total", ...SOURCE_DIRS.map((dir) => `${dir}/**`)];

describe("coverage-floors.json", () => {
  it("holds exactly the scopes the gate and the unit provider read", () => {
    const expected = ["unit", ...MERGED_SCOPES];
    expect(Object.keys(floors).toSorted()).toEqual(expected.toSorted());
  });

  it("states every floor as a whole percentage", () => {
    for (const [scope, entry] of Object.entries(byScope)) {
      for (const [metric, floor] of Object.entries(entry ?? {})) {
        // Floors are compared against a two-decimal percentage and are always
        // rounded DOWN to the integer, so the gate's "bump the floor" note
        // fires exactly once a scope gains a full point (see CONTRIBUTING,
        // "Floors and the ratchet rule").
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
    // Not a preference: `vitest.config.ts`'s `onEnd` reads `unit.lines` and
    // nothing else, so any other key here would be a floor nobody enforces,
    // which is worse than no floor. The policy reason for not adding a unit
    // branch gate (a second way for the pre-commit inner loop to refuse a
    // commit) is on the issue and in CONTRIBUTING; this holds the mechanism.
    expect(byScope.unit?.lines).toBeTypeOf("number");
    expect(Object.keys(byScope.unit ?? {})).toEqual(["lines"]);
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
 * git exports an absolute `GIT_DIR` to a hook in a linked worktree: inherited,
 * the gate would resolve `main` from the real repository and run its patch
 * half over whatever is checked out there. The four GitHub variables go for
 * the same reason on the other side: they decide whether the gate appends to
 * a step summary, which base ref it resolves, and whether it reaches for `gh`
 * to upsert a PR comment, and a unit run must do none of that. `undefined`
 * unsets a key rather than emptying it, which is how node builds a child's
 * environment.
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

/** The gate, run over a report whose `lib/**` branches figure is `branches`. */
function runGate(branches: Fraction): GateRun {
  const dir = mkdtempSync(join(sandbox, "run-"));
  const files: Record<string, Measured> = {
    "lib/a.ts": { lines: LIB_LINES, branches },
    ...UNMOVED,
  };
  mkdirSync(join(dir, "coverage", "merged"), { recursive: true });
  for (const path of Object.keys(files)) {
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    // The gate refuses a measured key that names no file on disk (#223), so
    // every path in the report is a real file in the sandbox.
    writeFileSync(join(dir, path), "export const measured = true;\n");
  }
  writeFileSync(
    join(dir, "coverage-floors.json"),
    `${JSON.stringify(SANDBOX_FLOORS, null, 2)}\n`,
  );
  writeFileSync(
    join(dir, "coverage", "merged", "lcov.info"),
    `${Object.entries(files)
      .map(([path, measured]) => record(path, measured))
      .join("\n")}\n`,
  );

  const run = spawnSync("node", [join(ROOT, "scripts", "coverage-gate.mjs")], {
    cwd: dir,
    env: CHILD_ENV,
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
    boundary: "floor + 1.00, the last row before the ratchet note",
    branches: { hit: 7800, of: 10000 },
    printed: "78.00%",
    note: "ok",
    refused: [],
    status: 0,
  },
  {
    boundary: "floor + 1.01, one hundredth past it",
    branches: { hit: 7801, of: 10000 },
    printed: "78.01%",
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
      const run = runGate(expected.branches);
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

/** An em dash or an en dash, the two the Voice rule forbids in copy. */
const DASH = /[\u2014\u2013]/;

describe("the gate's printed copy", () => {
  it("carries no em dash or en dash when both gates pass", () => {
    const run = runGate({ hit: 7800, of: 10000 });

    expect(run.status, run.stderr).toBe(0);
    // The whole line is expected rather than the character, so a failure
    // names the string to fix.
    expect(
      `${run.stdout}${run.stderr}`
        .split("\n")
        .filter((line) => DASH.test(line)),
    ).toEqual([]);
  });

  it("carries no em dash or en dash in the refusal a below-floor row prints", () => {
    const run = runGate({ hit: 9040, of: 11744 });

    expect(run.status, run.stderr).toBe(1);
    expect(
      `${run.stdout}${run.stderr}`
        .split("\n")
        .filter((line) => DASH.test(line)),
    ).toEqual([]);
  });
});
