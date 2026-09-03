import { describe, expect, it } from "vitest";
import {
  MUTATIONS_BLOCKED_REASON,
  resolveTestLabMode,
  TEST_LAB_TARGET_LABELS,
  type TestLabTarget,
} from "@/lib/test-lab";

/**
 * The Test Lab's target and its live-write permission (#6).
 *
 * Every control on `/dashboard/sandbox` fires an HTTP call, so two questions
 * decide what the page may render and what it may enable: where does the call
 * go, and may it write there. Both are answered on the server from the
 * process environment — this is the whole decision table, including the
 * combination that used to fall through the old `offline ? … : env` check: a
 * live-configured Studio that a missing credential has parked offline.
 */

describe("the Test Lab target", () => {
  it("names the emulator when Studio resolved offline", () => {
    expect(
      resolveTestLabMode({
        environment: "sandbox",
        offline: true,
        allowLive: false,
      }),
    ).toEqual({ target: "emulator", liveWritesAllowed: false });
  });

  it("names sandbox when credentials put Studio on PayPal's sandbox", () => {
    expect(
      resolveTestLabMode({
        environment: "sandbox",
        offline: false,
        allowLive: false,
      }),
    ).toEqual({ target: "sandbox", liveWritesAllowed: false });
  });

  it("names live whenever the environment is live", () => {
    expect(
      resolveTestLabMode({
        environment: "live",
        offline: false,
        allowLive: false,
      }).target,
    ).toBe("live");
  });

  it("still names live when a missing credential parked Studio offline", () => {
    // The conservative reading, and the one the live-refused e2e server runs
    // under: PAYPAL_ENVIRONMENT=live with no credentials. Calling this page
    // "Offline Emulator" would repaint it red the moment a secret is pasted
    // in — exactly when nobody is reading it any more.
    expect(
      resolveTestLabMode({
        environment: "live",
        offline: true,
        allowLive: false,
      }).target,
    ).toBe("live");
  });

  it("labels every target, so no target can render as undefined", () => {
    const targets: TestLabTarget[] = ["emulator", "sandbox", "live"];
    expect(targets.map((t) => TEST_LAB_TARGET_LABELS[t])).toEqual([
      "Offline Emulator",
      "PayPal Sandbox",
      "PayPal Live",
    ]);
  });
});

describe("the live-write permission", () => {
  it("is granted only by the opt-in, on a live target", () => {
    expect(
      resolveTestLabMode({
        environment: "live",
        offline: false,
        allowLive: true,
      }),
    ).toEqual({ target: "live", liveWritesAllowed: true });
  });

  it("is refused on a live target without the opt-in", () => {
    const mode = resolveTestLabMode({
      environment: "live",
      offline: true,
      allowLive: false,
    });
    expect(mode.liveWritesAllowed).toBe(false);
    // What the page disables its controls on.
    expect(mode.target === "live" && !mode.liveWritesAllowed).toBe(true);
  });

  it("is never claimed off a live target, whatever the opt-in says", () => {
    // STUDIO_ALLOW_LIVE left set while working offline or on sandbox must not
    // read back as "live writes allowed" — the flag is about live only, and a
    // truthy answer here would light the confirmation copy on simulated money.
    expect(
      resolveTestLabMode({
        environment: "sandbox",
        offline: true,
        allowLive: true,
      }).liveWritesAllowed,
    ).toBe(false);
    expect(
      resolveTestLabMode({
        environment: "sandbox",
        offline: false,
        allowLive: true,
      }).liveWritesAllowed,
    ).toBe(false);
  });

  it("states the reason in terms of the two variables that decide it", () => {
    expect(MUTATIONS_BLOCKED_REASON).toContain("PAYPAL_ENVIRONMENT=live");
    expect(MUTATIONS_BLOCKED_REASON).toContain("STUDIO_ALLOW_LIVE");
  });
});
