/**
 * `magicAmountExamples` (lib/emulator/scenario-cents.ts) — the values the
 * Test Lab's chips fill into the Amount field (#1022). The contract is the
 * round trip: every example is an amount the form accepts and, read back by
 * the emulator's own dispatcher, selects exactly the scenario it is named for.
 */
import { describe, expect, it } from "vitest";
import {
  FAILURE_SCENARIO_COUNT,
  SCENARIO_LABEL,
  magicAmountExamples,
} from "@/lib/emulator/scenario-cents";
import { failureScenarioFor } from "@/lib/emulator/failures";

/** The Amount input's `pattern` (components/dashboard/test-lab/orders-panel.tsx). */
const AMOUNT_PATTERN = /^[0-9]+([.][0-9]{1,2})?$/;

describe("magicAmountExamples", () => {
  const examples = magicAmountExamples();

  it("offers the plain success value first, then one example per scenario", () => {
    expect(examples).toHaveLength(FAILURE_SCENARIO_COUNT + 1);
    expect(examples[0]).toEqual({
      value: "10.00",
      scenario: null,
      label: "Success",
    });
    expect(new Set(examples.map((e) => e.value)).size).toBe(examples.length);
  });

  it.each(magicAmountExamples())(
    "$value is a valid amount that selects $label",
    ({ value, scenario, label }) => {
      expect(value).toMatch(AMOUNT_PATTERN);
      expect(failureScenarioFor(Number(value))).toBe(scenario);
      if (scenario) expect(label).toBe(SCENARIO_LABEL[scenario]);
    },
  );

  it("pads single-digit cents, so .09 is not read as .90", () => {
    expect(examples.map((e) => e.value)).toContain("10.09");
    expect(failureScenarioFor(10.09)).toBe("capture_denied");
  });

  it("keeps the scenario on another whole amount, including zero", () => {
    const zero = magicAmountExamples(0);
    expect(zero[0]?.value).toBe("0.00");
    for (const { value, scenario } of zero.slice(1)) {
      expect(value).toMatch(/^0\.\d{2}$/);
      expect(failureScenarioFor(Number(value))).toBe(scenario);
    }
  });
});
