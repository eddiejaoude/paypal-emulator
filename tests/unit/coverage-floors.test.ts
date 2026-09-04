/**
 * `scripts/coverage-gate.mjs` derives one project floor row per measured source
 * dir, so `coverage-floors.json` must hold a `lines` floor for `total` and for
 * every dir in `SOURCE_DIRS` — plus `unit`, which `vitest.config.ts` reads for
 * the fast pre-commit run.
 *
 * A dir added to `SOURCE_DIRS` without a floor (or a floor left behind after a
 * dir is dropped) is only visible after the ~6-minute merged coverage run,
 * where the gate exits 1. This catches both in the unit suite instead.
 */
import { describe, expect, it } from "vitest";
import { SOURCE_DIRS } from "../../scripts/coverage-common.mjs";
import floors from "../../coverage-floors.json" with { type: "json" };

const byScope: Record<string, { lines: number } | undefined> = floors;

describe("coverage-floors.json", () => {
  it("holds exactly the scopes the gate and the unit provider read", () => {
    const expected = [
      "unit",
      "total",
      ...SOURCE_DIRS.map((dir) => `${dir}/**`),
    ];
    expect(Object.keys(floors).toSorted()).toEqual(expected.toSorted());
  });

  it("states every floor as a whole percentage", () => {
    for (const scope of Object.keys(floors)) {
      const floor = byScope[scope]?.lines;
      // Floors are compared against a two-decimal percentage and are always
      // rounded DOWN to the integer, so the gate's "bump the floor" note fires
      // exactly once a scope gains a full point (see CONTRIBUTING, "Floors and
      // the ratchet rule").
      expect(floor, `${scope} has no lines floor`).toBeTypeOf("number");
      expect(Number.isInteger(floor), `${scope} floor is not whole`).toBe(true);
      expect(floor).toBeGreaterThan(0);
      expect(floor).toBeLessThanOrEqual(100);
    }
  });
});
