import { describe, expect, it } from "vitest";
import {
  resolveTestLabMode,
  TEST_LAB_TARGET_LABELS,
  type TestLabTarget,
} from "@/lib/test-lab";

/**
 * The Test Lab's target (#6, narrowed by #274).
 *
 * Every control on `/dashboard/sandbox` fires an HTTP call, so the page has to
 * answer one question before anything is pressed: where does that call land.
 *
 * It used to be two questions. The second — may this call WRITE — only had an
 * answer while live mode existed, and the awkward case it existed for was a
 * live-configured Studio that a missing credential had parked on the
 * emulator: naming that page "Offline Emulator" would have repainted it the
 * moment a secret was pasted in. Studio cannot be pointed at live at all any
 * more, so there is no target it can reach that it may not write to, and the
 * decision is down to a single bit.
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

  it("labels every target, so no target can render as undefined", () => {
    const targets: TestLabTarget[] = ["emulator", "sandbox"];
    expect(targets.map((t) => TEST_LAB_TARGET_LABELS[t])).toEqual([
      "Offline Emulator",
      "PayPal Sandbox",
    ]);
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
