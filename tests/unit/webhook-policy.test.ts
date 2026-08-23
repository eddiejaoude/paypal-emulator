/**
 * The webhook forward policy (lib/webhook-policy.ts) — the rule that decides
 * what may leave Studio for the developer's app.
 *
 * Every (origin × verification) pair is pinned here, because the whole point
 * of the module is that the answer never depends on where in the codebase you
 * ask from. The security-critical cases are the two "must never forward" ones:
 * a signature that failed, and an unauthenticated delivery off the tunnel.
 */
import { describe, expect, it } from "vitest";

import {
  decideForward,
  describeOverride,
  forwardBlockReason,
  FORWARD_BLOCK_REASONS,
  isBypassable,
  resolveUnverifiedForwardOverride,
  UNVERIFIED_FORWARD_ENV,
  type DeliveryOrigin,
  type EventVerification,
} from "@/lib/webhook-policy";

const ALL_VERIFICATIONS: EventVerification[] = [
  "verified",
  "studio-signed",
  "polled",
  "failed",
  "unverified",
  "verification-pending",
];

const ORIGINS: DeliveryOrigin[] = ["tunnel", "local", "unknown"];

describe("forwardBlockReason — the default (no bypass)", () => {
  it("never forwards a delivery whose signature FAILED, whatever the origin", () => {
    for (const origin of ORIGINS) {
      expect(forwardBlockReason("failed", origin)).toBe("signature-failed");
    }
  });

  it("never forwards an unauthenticated delivery that came off the tunnel", () => {
    expect(forwardBlockReason("unverified", "tunnel")).toBe(
      "unverified-tunnel",
    );
  });

  it("forwards an unsigned LOCAL delivery — loopback is already inside the trust boundary", () => {
    expect(forwardBlockReason("unverified", "local")).toBeNull();
  });

  it("refuses an unverified delivery whose origin was never recorded", () => {
    // Rows stored before Studio tracked origin could have come off the
    // tunnel. "We don't know" resolves to the strict answer, not the
    // convenient one — and says which refusal it is.
    expect(forwardBlockReason("unverified", "unknown")).toBe(
      "unverified-unknown-origin",
    );
  });

  it("keeps authentic deliveries retryable even with an unrecorded origin", () => {
    // Upgrading Studio must not strand a legitimate event that predates the
    // origin column.
    expect(forwardBlockReason("verified", "unknown")).toBeNull();
    expect(forwardBlockReason("studio-signed", "unknown")).toBeNull();
    expect(forwardBlockReason("polled", "unknown")).toBeNull();
  });

  it("forwards PayPal-verified, Studio-signed and polled deliveries", () => {
    expect(forwardBlockReason("verified", "tunnel")).toBeNull();
    expect(forwardBlockReason("verified", "local")).toBeNull();
    expect(forwardBlockReason("studio-signed", "local")).toBeNull();
    expect(forwardBlockReason("polled", "local")).toBeNull();
  });

  it("never forwards a delivery that is still waiting on PayPal's answer", () => {
    // Held is not a verdict. Relaying now could hand the app a forgery that
    // simply has not been caught yet.
    for (const origin of ORIGINS) {
      expect(forwardBlockReason("verification-pending", origin)).toBe(
        "verification-pending",
      );
    }
  });

  it("covers every verification state — no state falls through unhandled", () => {
    for (const verification of ALL_VERIFICATIONS) {
      for (const origin of ORIGINS) {
        const reason = forwardBlockReason(verification, origin);
        if (reason !== null) {
          expect(Object.keys(FORWARD_BLOCK_REASONS)).toContain(reason);
        }
      }
    }
  });
});

describe("decideForward", () => {
  it("returns a clean allow for deliveries the policy accepts", () => {
    expect(
      decideForward({ verification: "verified", origin: "tunnel" }),
    ).toEqual({ forward: true, blockReason: null, overridden: false });
  });

  it("refuses a failed signature and reports why", () => {
    const decision = decideForward({
      verification: "failed",
      origin: "tunnel",
    });
    expect(decision.forward).toBe(false);
    expect(decision.blockReason).toBe("signature-failed");
    expect(decision.overridden).toBe(false);
  });

  it("keeps the reason when the bypass forwards a rejected delivery", () => {
    // The event must still know it was rejected — otherwise the feed would
    // report a forged payload as a clean delivery.
    const decision = decideForward({
      verification: "failed",
      origin: "tunnel",
      overrideActive: true,
    });
    expect(decision).toEqual({
      forward: true,
      blockReason: "signature-failed",
      overridden: true,
    });
  });

  it("refuses to let the bypass forward a delivery awaiting verification", () => {
    // The bypass exists to exercise a handler's rejection path against a
    // JUDGED payload. A held delivery has no verdict to override, the answer
    // is still coming, and forwarding it now would also break the
    // exactly-once promotion that follows.
    const decision = decideForward({
      verification: "verification-pending",
      origin: "tunnel",
      overrideActive: true,
    });
    expect(decision).toEqual({
      forward: false,
      blockReason: "verification-pending",
      overridden: false,
    });
    expect(isBypassable("verification-pending")).toBe(false);
    expect(isBypassable("signature-failed")).toBe(true);
    expect(isBypassable("unverified-tunnel")).toBe(true);
    expect(isBypassable("unverified-unknown-origin")).toBe(true);
  });

  it("does not mark an allowed delivery as overridden when the bypass is on", () => {
    const decision = decideForward({
      verification: "verified",
      origin: "tunnel",
      overrideActive: true,
    });
    expect(decision).toEqual({
      forward: true,
      blockReason: null,
      overridden: false,
    });
  });

  it("blocks the same pairs the reason function does", () => {
    for (const verification of ALL_VERIFICATIONS) {
      for (const origin of ORIGINS) {
        const decision = decideForward({ verification, origin });
        expect(decision.forward).toBe(
          forwardBlockReason(verification, origin) === null,
        );
      }
    }
  });
});

describe("resolveUnverifiedForwardOverride", () => {
  it('is off unless the flag is exactly "true"', () => {
    for (const flag of [undefined, "", "false", "1", "yes", "TRUE"]) {
      expect(
        resolveUnverifiedForwardOverride({ flag, environment: "sandbox" }),
      ).toEqual({ requested: false, active: false, blockedBy: null });
    }
  });

  it("activates in sandbox when explicitly requested", () => {
    expect(
      resolveUnverifiedForwardOverride({
        flag: "true",
        environment: "sandbox",
      }),
    ).toEqual({ requested: true, active: true, blockedBy: null });
  });

  it("refuses to activate in live mode, and says so", () => {
    const override = resolveUnverifiedForwardOverride({
      flag: "true",
      environment: "live",
    });
    expect(override).toEqual({
      requested: true,
      active: false,
      blockedBy: "live-mode",
    });
    // A refused bypass must not silently look like an active one.
    expect(
      decideForward({
        verification: "failed",
        origin: "tunnel",
        overrideActive: override.active,
      }).forward,
    ).toBe(false);
  });
});

describe("describeOverride", () => {
  it("names the variable in every state so the message is actionable", () => {
    const states = [
      resolveUnverifiedForwardOverride({
        flag: "true",
        environment: "sandbox",
      }),
      resolveUnverifiedForwardOverride({ flag: "true", environment: "live" }),
    ];
    for (const state of states) {
      expect(describeOverride(state)).toContain(UNVERIFIED_FORWARD_ENV);
    }
    expect(
      describeOverride(
        resolveUnverifiedForwardOverride({
          flag: undefined,
          environment: "sandbox",
        }),
      ),
    ).toMatch(/not forwarded/i);
  });
});
