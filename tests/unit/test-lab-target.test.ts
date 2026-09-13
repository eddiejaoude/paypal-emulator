import { describe, expect, it } from "vitest";
import {
  resolveTestLabMode,
  resolveTestLabTab,
  TEST_LAB_TARGET_LABELS,
} from "@/lib/test-lab";

/**
 * The Test Lab's target (#6, narrowed by #274).
 *
 * Every control on `/dashboard/sandbox` fires an HTTP call, so the page has to
 * answer one question before anything is pressed: where does that call land.
 *
 * There is no target Studio can reach that it may not write to, so the
 * decision is a single bit: the resolved API target.
 */

describe("the Test Lab target", () => {
  it("names the emulator when Studio resolved offline", () => {
    expect(resolveTestLabMode({ offline: true })).toEqual({
      target: "emulator",
    });
  });

  it("names sandbox when credentials put Studio on PayPal's sandbox", () => {
    expect(resolveTestLabMode({ offline: false })).toEqual({
      target: "sandbox",
    });
  });

  it("offers no target beyond those two", () => {
    // The page names its target from this table, so a third entry is how a
    // target Studio cannot reach would get advertised as one it can.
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
