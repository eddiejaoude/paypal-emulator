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
 */
import { describe, expect, it } from "vitest";
import {
  SOURCE_DIRS,
  branchesPct,
  parseLcov,
} from "../../scripts/coverage-common.mjs";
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

  it("gates lines and branches on every merged scope", () => {
    for (const scope of MERGED_SCOPES) {
      expect(byScope[scope]?.lines, `${scope} has no lines floor`).toBeTypeOf(
        "number",
      );
      expect(
        byScope[scope]?.branches,
        `${scope} has no branches floor, so its decisions are ungated (#309)`,
      ).toBeTypeOf("number");
    }
  });

  it("leaves `unit` on lines alone", () => {
    // Deliberate, and the reason is where it is enforced: `unit` is checked in
    // vitest.config.ts's `onEnd` on every COVERAGE=1 run, which is the
    // pre-commit inner loop. A second metric there is a second way for a
    // commit to be refused by a number nobody was looking at, and the merged
    // gate already holds branches for the same code (#309).
    expect(byScope.unit?.lines).toBeTypeOf("number");
    expect(byScope.unit?.branches).toBeUndefined();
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
    // `-` is what lcov writes for a branch on a line that never ran. Skipping
    // those would report a file with no tests at all as fully covered, which
    // is the one answer a floor must never accept.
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
