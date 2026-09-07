import { describe, expect, it } from "vitest";
import { resolveTestLabMode, TEST_LAB_TARGET_LABELS } from "@/lib/test-lab";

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
