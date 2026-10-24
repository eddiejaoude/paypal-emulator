/**
 * The merged report's branches are a union of the two halves, not their sum
 * (#976).
 *
 * monocart merges two halves' copies of a branch only when the offsets each
 * half mapped back to the source are identical, and the unit half (Vitest's
 * transform) and the e2e half (a minified Turbopack build) rarely produce the
 * same ones: `if (guard) return guard;` in app/actions/approval.ts came back
 * as 1886-1910 from one and 1886-1914 from the other, and the minifier also
 * rewrites constructs outright. Every copy that did not match was kept, so
 * the merged report counted about unit plus e2e branches (21742 against 12477
 * and 13391 on one real run), and a branch floor moved with whatever the e2e
 * half happened to hit.
 *
 * The cases run in two layers. The helpers in coverage-common.mjs are pure
 * and are held here directly, boundaries included. The last block runs the
 * real `scripts/coverage-merge.mjs` over two synthetic raw halves of one
 * source file, built by two TypeScript targets that disagree the way the real
 * toolchains do (ES2019 lowers `??` into a ternary, ES2022 keeps it), because
 * the double count only exists once monocart has mapped both halves: that
 * case reads BRF 8 for a file with 6 outcomes without the union.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";
import { CoverageReport } from "monocart-coverage-reports";
import {
  branchConstructs,
  parseLcov,
  unionBranches,
  withUnionedBranches,
} from "../../scripts/coverage-common.mjs";
import { at } from "../support/at";

const ROOT = resolve(__dirname, "../..");

/** Outcomes per construct, which is what a branch floor counts. */
const outcomes = (sourcePath: string, source: string) =>
  branchConstructs(sourcePath, source).map((c) => c.arms.length);

/** Offset of `snippet` in `source`, failing loudly when it is not there. */
const offset = (source: string, snippet: string, from = 0) => {
  const found = source.indexOf(snippet, from);
  if (found < 0) throw new Error(`"${snippet}" is not in the source`);
  return found;
};

describe("branchConstructs", () => {
  it("counts one outcome per arm, case, default value and chain operand", () => {
    const source = [
      "export function f(a: boolean, b: boolean, c = 1) {",
      "  if (a) return 1;",
      "  if (b) { c += 1; } else { c -= 1; }",
      "  const d = a ? 'x' : 'y';",
      "  switch (c) { case 1: break; case 2: break; default: break; }",
      "  return (a && b) || c > 2 || d === 'x';",
      "}",
    ].join("\n");

    // The default value, both ifs (the first with its implicit else), the
    // ternary, three cases, and one logical chain of four operands: a chain
    // is one group across its operators and parentheses.
    expect(outcomes("lib/f.ts", source)).toEqual([1, 2, 2, 2, 3, 4]);
    expect(at(branchConstructs("lib/f.ts", source), 1).arms[1]).toBeNull();
  });

  it("counts a ternary arm that starts a chain as two groups, unlike monocart", () => {
    // monocart links the `??` chain into the ternary's group because both have
    // a location at `b`, and reports three outcomes. The source has two
    // decisions, so the population here is two plus two (#976 review).
    const source =
      'export const t = (x: boolean, a: string, b: string | null) => x ? a : b ?? "c";\n';
    expect(outcomes("lib/t.ts", source)).toEqual([2, 2]);
  });

  it.each([
    {
      shape: "a guard that returns, then the next statement",
      body: ["if (a) return 1;", "return n;"],
      expected: ["return n;"],
    },
    {
      shape: "a block body ending in throw",
      body: [
        "if (a) { n += 1; throw new Error('x'); }",
        "n -= 1;",
        "return n;",
      ],
      expected: ["n -= 1;"],
    },
    {
      shape: "a guard inside a case clause",
      body: ["switch (n) { case 1: if (a) break; n = 2; }", "return n;"],
      expected: [null, "n = 2;"],
    },
    {
      shape: "a body that can complete, so the next statement runs either way",
      body: ["if (a) { n += 1; }", "return n;"],
      expected: [null],
    },
    {
      shape: "an empty body",
      body: ["if (a) {}", "return n;"],
      expected: [null],
    },
    {
      shape: "an if with an else",
      body: ["if (a) return 1; else n = 0;", "return n;"],
      expected: [null],
    },
    {
      shape: "an else-if, whose next statement the first branch reaches too",
      body: ["if (b) { n = 1; } else if (a) { return 1; }", "return n;"],
      expected: [null, null],
    },
    {
      shape: "a brace-less loop body, whose next statement runs on loop exit",
      body: ["for (;;) if (a) break;", "return n;"],
      expected: [null],
    },
    {
      shape: "a guard followed by a hoisted function declaration",
      body: ["if (a) return 1;", "function g() { return 2; }", "return g();"],
      expected: [null],
    },
    {
      shape: "a guard that is the last statement of its block",
      body: ["if (a) return 1;"],
      expected: [null],
    },
  ])(
    "resolves the fall-through statement from the tree: $shape",
    ({ body, expected }) => {
      const source = [
        "export function e(a: boolean, b: boolean, n: number) {",
        ...body.map((line) => `  ${line}`),
        "}",
      ].join("\n");
      expect(
        branchConstructs("lib/e.ts", source).map(
          ({ fallThrough }) =>
            fallThrough && source.slice(fallThrough.start, fallThrough.end),
        ),
      ).toEqual(expected);
    },
  );

  it("reports the line each construct starts on", () => {
    const source = "const x = 1;\n\nexport const y = x > 0 ? 1 : 2;\n";
    expect(branchConstructs("lib/y.ts", source).map((c) => c.line)).toEqual([
      3,
    ]);
  });

  it("counts a nested logical chain inside an operand as its own group", () => {
    // `f(b && c)` is a call: its argument is not an operand of the outer
    // chain, so monocart sees two groups, not one of four.
    const source =
      "export const g = (a: boolean, b: boolean, c: boolean, f: (x: boolean) => boolean) => a || f(b && c);\n";
    expect(outcomes("lib/g.ts", source)).toEqual([2, 2]);
  });

  it("parses JSX in a .tsx file", () => {
    const source =
      "export const A = ({ on }: { on: boolean }) => <p>{on && <b>on</b>}</p>;\n";
    expect(outcomes("components/a.tsx", source)).toEqual([2]);
  });

  it("finds no branches in a file without any, nor in type-level conditionals", () => {
    expect(outcomes("lib/empty.ts", "")).toEqual([]);
    expect(
      outcomes(
        "lib/types.ts",
        "export type Pick<T> = T extends string ? 'a' : 'b';\nexport const k = 1;\n",
      ),
    ).toEqual([]);
  });
});

describe("unionBranches", () => {
  // The approval.ts case in miniature: one `if`, reported by both halves with
  // the same start and a different end.
  const SOURCE = [
    "export function guard(blocked: string | null) {",
    "  if (blocked) return blocked;",
    "  return 'ok';",
    "}",
  ].join("\n");
  const IF = offset(SOURCE, "if (blocked)");
  const THEN = offset(SOURCE, "return blocked;");
  const REST = offset(SOURCE, "return 'ok'");

  it("counts one copy of a branch two halves mapped with different ends", () => {
    const { branches, unplaced } = unionBranches({
      sourcePath: "lib/guard.ts",
      source: SOURCE,
      locations: [
        // Unit: the guard tripped once, its implicit else ran four times.
        { start: THEN, end: THEN + 15, count: 1 },
        { start: IF, end: IF + 28, count: 4, none: true },
        // E2E: never tripped, the mapped ends a few characters further on.
        { start: THEN, end: THEN + 19, count: 0 },
        { start: IF, end: IF + 32, count: 6, none: true },
      ],
    });

    expect(branches).toEqual([{ line: 2, counts: [1, 6] }]);
    expect(unplaced).toEqual({ taken: 0, missed: 0 });
  });

  it("takes an outcome when either half took it, and only then", () => {
    const run = (unit: number, e2e: number) =>
      unionBranches({
        sourcePath: "lib/guard.ts",
        source: SOURCE,
        locations: [
          { start: THEN, end: THEN + 15, count: unit },
          { start: THEN, end: THEN + 19, count: e2e },
        ],
      }).branches.map((b) => b.counts);

    expect(run(0, 0)).toEqual([[0, 0]]);
    expect(run(1, 0)).toEqual([[1, 0]]);
    expect(run(0, 3)).toEqual([[3, 0]]);
  });

  it("keeps the whole population for a file no half reported on", () => {
    // An `all`-injected file reaches the union with no locations: its outcomes
    // are still found, all of them missed.
    expect(
      unionBranches({
        sourcePath: "lib/guard.ts",
        source: SOURCE,
        locations: [],
      }),
    ).toEqual({
      branches: [{ line: 2, counts: [0, 0] }],
      unplaced: { taken: 0, missed: 0 },
    });
  });

  it("credits the skipped body of a guard from anywhere in the statement after it", () => {
    // A minifier's `if (x) return a; return b` becomes a ternary whose
    // alternate maps to `b`, inside the statement after the `if`, or to the
    // statement itself. Either way that statement began, so the guard did not
    // return: the implicit else ran. Comments between them change nothing.
    const commented = SOURCE.replace(
      "\n  return 'ok'",
      "\n\n  // why\n  return 'ok'",
    );
    for (const source of [SOURCE, commented]) {
      for (const snippet of ["return 'ok'", "'ok'"]) {
        const start = offset(source, snippet);
        expect(
          unionBranches({
            sourcePath: "lib/guard.ts",
            source,
            locations: [{ start, end: start + snippet.length, count: 2 }],
          }),
        ).toEqual({
          branches: [{ line: 2, counts: [0, 2] }],
          unplaced: { taken: 0, missed: 0 },
        });
      }
    }
  });

  it("credits nothing to an else-if from the statement after it", () => {
    // `rest()` runs whenever `won` is true, without the inner `if` ever being
    // evaluated, so a hit there says nothing about it (the
    // lib/webhook-ingest.ts:675 shape).
    const source = [
      "export function relay(won: boolean, late: boolean) {",
      "  if (won) {",
      "    note();",
      "  } else if (late) {",
      "    return 'late';",
      "  }",
      "  return rest();",
      "}",
      "declare function note(): void;",
      "declare function rest(): string;",
    ].join("\n");
    const rest = offset(source, "rest()");
    expect(
      unionBranches({
        sourcePath: "lib/relay.ts",
        source,
        locations: [{ start: rest, end: rest + 6, count: 3 }],
      }),
    ).toEqual({
      branches: [
        { line: 2, counts: [0, 0] },
        { line: 4, counts: [0, 0] },
      ],
      unplaced: { taken: 1, missed: 0 },
    });
  });

  it.each([
    { count: 2, unplaced: { taken: 1, missed: 0 } },
    { count: 0, unplaced: { taken: 0, missed: 1 } },
  ])(
    "drops a location on no outcome, after an if whose body can fall through (count $count)",
    ({ count, unplaced }) => {
      // `n += 1` does not leave, so `return n` running says nothing about
      // which way the `if` went: it is counted as unplaced, by its count.
      const source = [
        "export function m(a: boolean) {",
        "  let n = 0;",
        "  if (a) { n += 1; }",
        "  return n;",
        "}",
      ].join("\n");
      const rest = offset(source, "return n");
      expect(
        unionBranches({
          sourcePath: "lib/m.ts",
          source,
          locations: [{ start: rest, end: rest + 9, count }],
        }),
      ).toEqual({ branches: [{ line: 3, counts: [0, 0] }], unplaced });
    },
  );

  it("credits every outcome that holds the location, not only the innermost", () => {
    const source =
      "export const h = (a: boolean, b: boolean) => (a ? (b ? 1 : 2) : 3);\n";
    const inner = offset(source, "2");
    const { branches } = unionBranches({
      sourcePath: "lib/h.ts",
      source,
      locations: [{ start: inner, end: inner + 1, count: 1 }],
    });

    // `2` ran, so the inner ternary's alternate was taken, and so was the
    // outer ternary's consequent that holds it.
    expect(branches.map((b) => b.counts)).toEqual([
      [1, 0],
      [0, 1],
    ]);
  });

  it("credits an arm that starts at a parenthesis monocart's location skips", () => {
    // lib/subscription-status.ts:51 in miniature. acorn drops the paren, so
    // monocart's alternate starts one character inside the source's arm, on
    // the `??` operand. Both the arm and the operand ran.
    const source =
      'export const s = (value: unknown) => typeof value === "string" ? value : (JSON.stringify(value) ?? "");\n';
    const json = offset(source, "JSON");
    const { branches, unplaced } = unionBranches({
      sourcePath: "lib/s.ts",
      source,
      locations: [{ start: json, end: json + 28, count: 7 }],
    });

    expect(branches.map((b) => b.counts)).toEqual([
      [0, 7],
      [7, 0],
    ]);
    expect(unplaced).toEqual({ taken: 0, missed: 0 });
  });

  it("places a none location on the innermost if with no else around it", () => {
    const source = [
      "export function n(a: boolean, b: boolean) {",
      "  if (a) {",
      "    if (b) return 1;",
      "  }",
      "  return 0;",
      "}",
    ].join("\n");
    const inner = offset(source, "if (b)");
    const { branches } = unionBranches({
      sourcePath: "lib/n.ts",
      source,
      locations: [{ start: inner, end: inner + 16, count: 2, none: true }],
    });

    expect(branches).toEqual([
      { line: 2, counts: [0, 0] },
      { line: 3, counts: [0, 2] },
    ]);
  });

  it("leaves out outcomes monocart reports as ignored, and ignored locations", () => {
    const { branches, unplaced } = unionBranches({
      sourcePath: "lib/guard.ts",
      source: SOURCE,
      locations: [{ start: THEN, end: THEN + 15, count: 1, ignored: true }],
      ignores: [{ start: IF, end: REST - 1 }],
    });

    expect(branches).toEqual([]);
    expect(unplaced).toEqual({ taken: 0, missed: 0 });
  });
});

describe("withUnionedBranches", () => {
  const LCOV = [
    "TN:",
    "SF:lib/guard.ts",
    "DA:1,1",
    "DA:2,1",
    "LF:2",
    "LH:2",
    "BRDA:2,0,0,1",
    "BRDA:2,0,1,4",
    "BRDA:2,1,0,0",
    "BRDA:2,1,1,6",
    "BRF:4",
    "BRH:3",
    "end_of_record",
    "TN:",
    "SF:lib/plain.ts",
    "DA:1,0",
    "LF:1",
    "LH:0",
    "BRF:0",
    "BRH:0",
    "end_of_record",
    "",
  ].join("\n");

  it("swaps every record's branch lines for the union and keeps the rest", () => {
    const out = withUnionedBranches(
      LCOV,
      new Map([
        ["lib/guard.ts", [{ line: 2, counts: [1, 6] }]],
        ["lib/plain.ts", []],
      ]),
    );

    expect(out).toBe(
      [
        "TN:",
        "SF:lib/guard.ts",
        "DA:1,1",
        "DA:2,1",
        "LF:2",
        "LH:2",
        "BRDA:2,0,0,1",
        "BRDA:2,0,1,6",
        "BRF:2",
        "BRH:2",
        "end_of_record",
        "TN:",
        "SF:lib/plain.ts",
        "DA:1,0",
        "LF:1",
        "LH:0",
        "BRF:0",
        "BRH:0",
        "end_of_record",
        "",
      ].join("\n"),
    );
    // The gate's reader agrees: lines untouched, two outcomes, both taken.
    const guard = parseLcov(out).get("lib/guard.ts");
    expect(guard?.da.size).toBe(2);
    expect(guard?.brda).toEqual(["1", "6"]);
  });

  it("refuses a record the union has no entry for", () => {
    expect(() =>
      withUnionedBranches(LCOV, new Map([["lib/guard.ts", []]])),
    ).toThrow(/lib\/plain\.ts/);
  });
});

describe("scripts/coverage-merge.mjs", () => {
  const SOURCE = [
    "export function pick(flag: boolean, value?: string | null): string {",
    '  if (flag) return "on";',
    '  const fallback = value ?? "none";',
    '  return fallback.length > 3 ? "long" : "short";',
    "}",
    "",
  ].join("\n");

  let sandbox: string;

  beforeAll(() => {
    sandbox = mkdtempSync(join(tmpdir(), "coverage-merge-"));
  });

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  /** One half's build of SOURCE: generated code and its source map. */
  const build = (target: ts.ScriptTarget) => {
    const out = ts.transpileModule(SOURCE, {
      fileName: "lib/pick.ts",
      compilerOptions: {
        target,
        module: ts.ModuleKind.ESNext,
        sourceMap: true,
        inlineSources: true,
      },
    });
    const map: unknown = JSON.parse(out.sourceMapText ?? "{}");
    return {
      code: out.outputText.replace(/\/\/# sourceMappingURL=.*\n?$/, ""),
      map: { ...(map as object), sources: ["../lib/pick.ts"] },
    };
  };

  type Block = { startOffset: number; endOffset: number; count: number };

  /**
   * Writes one half's raw dump the way the suites do, through monocart's own
   * `raw` report, with V8 block ranges for the code that did NOT run: V8
   * reports a zero-count range for each untaken block and lets taken code
   * inherit its function's count.
   */
  const writeHalf = async (
    half: "unit" | "e2e",
    target: ts.ScriptTarget,
    untaken: (code: string) => Block[],
  ) => {
    const { code, map } = build(target);
    const report = new CoverageReport({
      name: half,
      logging: "error",
      outputDir: join(sandbox, "coverage", half),
      reports: [["raw", { outputDir: "raw" }]],
    });
    await report.add([
      {
        url: `file://${join(sandbox, "dist", `${half}.js`)}`,
        scriptId: half,
        source: code,
        sourceMap: map,
        functions: [
          {
            functionName: "",
            isBlockCoverage: true,
            ranges: [{ startOffset: 0, endOffset: code.length, count: 1 }],
          },
          {
            functionName: "pick",
            isBlockCoverage: true,
            ranges: [
              {
                startOffset: offset(code, "function pick"),
                endOffset: code.lastIndexOf("}") + 1,
                count: 1,
              },
              ...untaken(code),
            ],
          },
        ],
      },
    ]);
    await report.generate();
  };

  it("counts each outcome of a file once, however the halves mapped it", async () => {
    mkdirSync(join(sandbox, "lib"), { recursive: true });
    writeFileSync(join(sandbox, "lib", "pick.ts"), SOURCE);

    // Unit, built for ES2022 (`??` kept): pick(true). Everything after the
    // early return is skipped.
    await writeHalf("unit", ts.ScriptTarget.ES2022, (code) => {
      const after = offset(code, 'return "on";') + 'return "on";'.length;
      return [
        { startOffset: after, endOffset: code.lastIndexOf("}"), count: 0 },
      ];
    });
    // E2E, built for ES2019 (`??` lowered to a ternary): pick(false, null).
    // The early return, the ternary's `value` arm and "long" are skipped.
    await writeHalf("e2e", ts.ScriptTarget.ES2019, (code) => {
      const early = offset(code, 'return "on";');
      const lowered = offset(code, "? value") + 2;
      const long = offset(code, '"long"');
      return [
        { startOffset: early, endOffset: early + 12, count: 0 },
        { startOffset: lowered, endOffset: lowered + 5, count: 0 },
        { startOffset: long, endOffset: long + 6, count: 0 },
      ];
    });

    // The runtime running this suite, not whichever `node` is first on PATH,
    // and no claim on stderr: a runtime warning is not a failed merge, and the
    // status and the lcov below are what prove the run.
    const run = spawnSync(
      process.execPath,
      [join(ROOT, "scripts", "coverage-merge.mjs")],
      { cwd: sandbox, encoding: "utf8" },
    );
    expect(run.status, run.stderr).toBe(0);

    const lcov = readFileSync(
      join(sandbox, "coverage", "merged", "lcov.info"),
      "utf8",
    );
    const pick = parseLcov(lcov).get("lib/pick.ts");
    // Six outcomes in the source: the `if` and its implicit else, both
    // operands of `??`, both arms of the ternary. monocart alone keeps the
    // ES2022 `??` group and the ES2019 ternary and `&&` it was lowered to
    // side by side, and reports eight.
    expect(pick?.brda).toHaveLength(6);
    expect(lcov).toContain("BRF:6\n");
    // Each half took a different side of the `if` and of `??`; together they
    // missed only "long".
    expect(
      pick?.brda.filter((taken: string) => Number(taken) > 0),
    ).toHaveLength(5);
    expect(lcov).toContain("BRDA:4,2,0,0\n");
  }, 60_000);
});
