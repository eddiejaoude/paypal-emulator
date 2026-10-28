import { describe, expect, it } from "vitest";
import {
  resolveTestLabMode,
  resolveTestLabTab,
  TEST_LAB_TARGET_LABELS,
} from "@/lib/test-lab";

/**
 * Test Lab resolution at its external boundaries: #6 and #274 for the request
 * target, and #395 for task navigation.
 *
 * The target is exactly the emulator or PayPal sandbox; another label would
 * advertise a destination PayPal Emulator cannot reach. The task resolver validates
 * `?tab=` against that mode, lets a valid `?simulate=` deep link fall back to
 * Webhooks, and otherwise falls back to Orders.
 */

describe("the Test Lab target", () => {
  it("names the emulator when PayPal Emulator resolved offline", () => {
    expect(resolveTestLabMode({ offline: true })).toEqual({
      target: "emulator",
    });
  });

  it("names sandbox when credentials put PayPal Emulator on PayPal's sandbox", () => {
    expect(resolveTestLabMode({ offline: false })).toEqual({
      target: "sandbox",
    });
  });

  it("offers no target beyond those two", () => {
    // The page names its target from this table, so a third entry is how a
    // target PayPal Emulator cannot reach would get advertised as one it can.
    expect(Object.keys(TEST_LAB_TARGET_LABELS).sort()).toEqual([
      "emulator",
      "sandbox",
    ]);
  });
});

describe("the Test Lab task URL", () => {
  it("accepts an available task and rejects a mode-specific one", () => {
    expect(
      resolveTestLabTab({
        tab: "subscriptions",
        target: "sandbox",
        hasReference: true,
        hasSimulatorEvent: false,
      }),
    ).toBe("subscriptions");
    expect(
      resolveTestLabTab({
        tab: "scenarios",
        target: "sandbox",
        hasReference: true,
        hasSimulatorEvent: false,
      }),
    ).toBe("orders");
  });

  it("opens valid simulator deep links unless an available task is explicit", () => {
    expect(
      resolveTestLabTab({
        tab: null,
        target: "emulator",
        hasReference: true,
        hasSimulatorEvent: true,
      }),
    ).toBe("webhooks");
    expect(
      resolveTestLabTab({
        tab: "reference",
        target: "emulator",
        hasReference: true,
        hasSimulatorEvent: true,
      }),
    ).toBe("reference");
  });

  it("falls back to Orders when URL input names no available task", () => {
    expect(
      resolveTestLabTab({
        tab: "constructor",
        target: "emulator",
        hasReference: false,
        hasSimulatorEvent: false,
      }),
    ).toBe("orders");
    expect(
      resolveTestLabTab({
        tab: "reference",
        target: "emulator",
        hasReference: false,
        hasSimulatorEvent: false,
      }),
    ).toBe("orders");
  });
});
