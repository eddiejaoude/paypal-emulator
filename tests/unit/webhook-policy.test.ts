/**
 * The webhook forward policy (lib/webhook-policy.ts) — the rule that decides
 * what may leave PayPal Emulator for the developer's app.
 *
 * Every (origin × verification) pair is pinned here, because the whole point
 * of the module is that the answer never depends on where in the codebase you
 * ask from. The security-critical cases are the two "must never forward" ones:
 * a signature that failed, and an unauthenticated delivery off the tunnel.
 */
import { describe, expect, it } from "vitest";

import {
  decideFaultForward,
  decideForward,
  describeOverride,
  FAULT_CASES,
  forwardBlockReason,
  FORWARD_BLOCK_REASONS,
  isBypassable,
  isFaultCase,
  resolveUnverifiedForwardOverride,
  UNVERIFIED_FORWARD_ENV,
  type DeliveryOrigin,
  type FaultCase,
  type ForwardBlockReason,
  type ForwardDecision,
  type EventVerification,
} from "@/lib/webhook-policy";

const ALL_VERIFICATIONS: EventVerification[] = [
  "verified",
  "paypal-emulator-signed",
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
    // Rows stored before PayPal Emulator tracked origin could have come off the
    // tunnel. "We don't know" resolves to the strict answer, not the
    // convenient one — and says which refusal it is.
    expect(forwardBlockReason("unverified", "unknown")).toBe(
      "unverified-unknown-origin",
    );
  });

  it("keeps authentic deliveries retryable even with an unrecorded origin", () => {
    // Upgrading PayPal Emulator must not strand a legitimate event that predates the
    // origin column.
    expect(forwardBlockReason("verified", "unknown")).toBeNull();
    expect(forwardBlockReason("paypal-emulator-signed", "unknown")).toBeNull();
    expect(forwardBlockReason("polled", "unknown")).toBeNull();
  });

  it("forwards PayPal-verified, PayPal Emulator-signed and polled deliveries", () => {
    expect(forwardBlockReason("verified", "tunnel")).toBeNull();
    expect(forwardBlockReason("verified", "local")).toBeNull();
    expect(forwardBlockReason("paypal-emulator-signed", "local")).toBeNull();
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

describe("decideForward — every verification × origin × override cell, pinned", () => {
  type Cell = [
    verification: EventVerification,
    origin: DeliveryOrigin,
    overrideActive: boolean,
    expected: ForwardDecision,
  ];
  const ALLOW = { forward: true, blockReason: null, overridden: false };
  const block = (blockReason: ForwardBlockReason) => ({
    forward: false,
    blockReason,
    overridden: false,
  });
  const bypass = (blockReason: ForwardBlockReason) => ({
    forward: true,
    blockReason,
    overridden: true,
  });

  // Written out by hand rather than derived, so a change to the policy has
  // to be a change to this table too.
  const MATRIX: Cell[] = [
    // verified — PayPal said yes. Forwards everywhere; the bypass is moot.
    ["verified", "tunnel", false, ALLOW],
    ["verified", "local", false, ALLOW],
    ["verified", "unknown", false, ALLOW],
    ["verified", "tunnel", true, ALLOW],
    ["verified", "local", true, ALLOW],
    ["verified", "unknown", true, ALLOW],
    // paypal-emulator-signed — offline HMAC. The policy trusts the label; the route
    // only ever assigns it to local deliveries.
    ["paypal-emulator-signed", "tunnel", false, ALLOW],
    ["paypal-emulator-signed", "local", false, ALLOW],
    ["paypal-emulator-signed", "unknown", false, ALLOW],
    ["paypal-emulator-signed", "tunnel", true, ALLOW],
    ["paypal-emulator-signed", "local", true, ALLOW],
    ["paypal-emulator-signed", "unknown", true, ALLOW],
    // polled — PayPal Emulator fetched it itself.
    ["polled", "tunnel", false, ALLOW],
    ["polled", "local", false, ALLOW],
    ["polled", "unknown", false, ALLOW],
    ["polled", "tunnel", true, ALLOW],
    ["polled", "local", true, ALLOW],
    ["polled", "unknown", true, ALLOW],
    // failed — forged or tampered. Blocked everywhere; bypassable.
    ["failed", "tunnel", false, block("signature-failed")],
    ["failed", "local", false, block("signature-failed")],
    ["failed", "unknown", false, block("signature-failed")],
    ["failed", "tunnel", true, bypass("signature-failed")],
    ["failed", "local", true, bypass("signature-failed")],
    ["failed", "unknown", true, bypass("signature-failed")],
    // unverified — nobody could check it. Origin decides; bypassable.
    ["unverified", "tunnel", false, block("unverified-tunnel")],
    ["unverified", "local", false, ALLOW],
    ["unverified", "unknown", false, block("unverified-unknown-origin")],
    ["unverified", "tunnel", true, bypass("unverified-tunnel")],
    ["unverified", "local", true, ALLOW],
    ["unverified", "unknown", true, bypass("unverified-unknown-origin")],
    // verification-pending — held. Blocked everywhere; NOT bypassable.
    ["verification-pending", "tunnel", false, block("verification-pending")],
    ["verification-pending", "local", false, block("verification-pending")],
    ["verification-pending", "unknown", false, block("verification-pending")],
    ["verification-pending", "tunnel", true, block("verification-pending")],
    ["verification-pending", "local", true, block("verification-pending")],
    ["verification-pending", "unknown", true, block("verification-pending")],
  ];

  it("has a row for every cell", () => {
    expect(MATRIX).toHaveLength(ALL_VERIFICATIONS.length * ORIGINS.length * 2);
    const keys = new Set(MATRIX.map(([v, o, b]) => `${v}|${o}|${b}`));
    expect(keys.size).toBe(MATRIX.length);
  });

  it.each(MATRIX)(
    "%s × %s × override=%s",
    (verification, origin, overrideActive, expected) => {
      expect(decideForward({ verification, origin, overrideActive })).toEqual(
        expected,
      );
      // Omitting the flag is the same as false.
      if (!overrideActive) {
        expect(decideForward({ verification, origin })).toEqual(expected);
      }
    },
  );

  it("the bypass never forwards MORE than the four block reasons allow", () => {
    // Only the three bypassable reasons flip; nothing else moves.
    const flipped = MATRIX.filter(
      ([v, o, b, e]) =>
        b &&
        e.forward !== decideForward({ verification: v, origin: o }).forward,
    );
    expect(flipped.map(([, , , e]) => e.blockReason).sort()).toEqual([
      "signature-failed",
      "signature-failed",
      "signature-failed",
      "unverified-tunnel",
      "unverified-unknown-origin",
    ]);
  });

  it("every block reason has operator-facing copy", () => {
    for (const [, , , expected] of MATRIX) {
      if (expected.blockReason) {
        expect(FORWARD_BLOCK_REASONS[expected.blockReason]).toMatch(/\S/);
      }
    }
  });
});

describe("resolveUnverifiedForwardOverride", () => {
  it('is off unless the flag is exactly "true"', () => {
    for (const flag of [undefined, "", "false", "1", "yes", "TRUE"]) {
      expect(resolveUnverifiedForwardOverride(flag)).toBe(false);
    }
  });

  it("is on when explicitly requested", () => {
    expect(resolveUnverifiedForwardOverride("true")).toBe(true);
  });

  it("is the only thing that can lift a refusal", () => {
    // The flag used to be refusable by the mode it ran in, so "requested"
    // and "honoured" were two different facts and the UI had to say which
    // one it was showing. There is one fact now: what the variable says is
    // what the policy does, and a failed signature is forwarded on exactly
    // that basis.
    for (const flag of [undefined, "true"]) {
      const active = resolveUnverifiedForwardOverride(flag);
      expect(
        decideForward({
          verification: "failed",
          origin: "tunnel",
          overrideActive: active,
        }).forward,
      ).toBe(active);
    }
  });
});

describe("describeOverride", () => {
  it("is the real environment variable name, not a placeholder", () => {
    // The docs, SECURITY.md and the health check all print this; a rename
    // here silently disconnects the flag from every instruction that names it.
    expect(UNVERIFIED_FORWARD_ENV).toBe("PAYPAL_EMULATOR_FORWARD_UNVERIFIED");
  });

  it("says what is happening and what to do about it, in both states", () => {
    const active = describeOverride(true);
    // Names the variable, so the operator can act on the message alone.
    expect(active).toContain(UNVERIFIED_FORWARD_ENV);
    expect(active).toContain("ARE being forwarded to your app");
    expect(active).toContain("Development only");
    expect(active).toContain("unset it to restore the fail-closed default");

    expect(describeOverride(false)).toMatch(/not forwarded/i);
  });
});

describe("FORWARD_BLOCK_REASONS — operator-facing copy", () => {
  // Each refusal's explanation has to say three things: what PayPal Emulator found,
  // that it kept the delivery, and that it did not forward it. Pinned phrase
  // by phrase so no sentence can quietly go missing.
  it("signature-failed: a forgery, stored, not forwarded", () => {
    const copy = FORWARD_BLOCK_REASONS["signature-failed"];
    expect(copy).toContain("Signature verification returned FAILURE");
    expect(copy).toContain("forged or was modified in transit");
    expect(copy).toContain("stored it for inspection and did not forward it");
  });

  it("unverified-tunnel: off the internet, unconfirmed, stored, not forwarded", () => {
    const copy = FORWARD_BLOCK_REASONS["unverified-tunnel"];
    expect(copy).toContain("Arrived through the public tunnel");
    expect(copy).toContain("without a confirmed PayPal signature");
    expect(copy).toContain("cannot tell it apart from a forged delivery");
    expect(copy).toContain("Stored for inspection, not forwarded");
  });

  it("unverified-unknown-origin: pre-origin-tracking row, fail closed", () => {
    const copy = FORWARD_BLOCK_REASONS["unverified-unknown-origin"];
    expect(copy).toContain(
      "Stored before PayPal Emulator recorded where deliveries came from",
    );
    expect(copy).toContain("signature was never confirmed");
    expect(copy).toContain("from the public tunnel or from this machine");
    expect(copy).toContain("so it is not forwarded");
  });

  it("verification-pending: held not rejected, redelivery asked, re-verify offered", () => {
    const copy = FORWARD_BLOCK_REASONS["verification-pending"];
    expect(copy).toContain("could not reach PayPal to check this signature");
    expect(copy).toContain("It is held, not rejected");
    expect(copy).toContain("PayPal was asked to deliver again");
    expect(copy).toContain("you can re-verify it from here");
    expect(copy).toContain("Nothing is forwarded until PayPal answers");
  });
});

/**
 * The Test Lab fault cases (#359). The acceptance criterion this pins: no
 * fault case gets past the fail-closed policy unless it exists to test the
 * refusal itself.
 */
describe("decideFaultForward", () => {
  const FAULTS = Object.keys(FAULT_CASES) as FaultCase[];

  it("sends a validly signed fault case exactly as the policy sends any local delivery", () => {
    for (const fault of FAULTS) {
      expect(decideFaultForward(fault, "paypal-emulator-signed")).toEqual(
        decideForward({
          verification: "paypal-emulator-signed",
          origin: "local",
        }),
      );
    }
  });

  it("sends a failed signature only for the cases that test the refusal, and keeps the reason", () => {
    for (const fault of FAULTS) {
      const decision = decideFaultForward(fault, "failed");
      expect(decision.forward, fault).toBe(FAULT_CASES[fault].testsRefusal);
      expect(decision.blockReason).toBe("signature-failed");
      // Never reported as the PAYPAL_EMULATOR_FORWARD_UNVERIFIED bypass.
      expect(decision.overridden).toBe(false);
    }
  });

  it("names exactly the two forged cases as refusal tests", () => {
    expect(FAULTS.filter((fault) => FAULT_CASES[fault].testsRefusal)).toEqual([
      "tampered-body",
      "invalid-signature",
    ]);
  });

  it("never lets a fault case past a verdict that is not a signature failure", () => {
    // verification-pending is not a refusal a test may override: it is a
    // missing answer, exactly as it is for the bypass.
    for (const fault of FAULTS) {
      expect(decideFaultForward(fault, "verification-pending").forward).toBe(
        false,
      );
    }
  });
});

describe("isFaultCase", () => {
  it.each(["dropped", "receiver-timeout", "tampered-body"])(
    "accepts %s",
    (name) => {
      expect(isFaultCase(name)).toBe(true);
    },
  );

  it.each(["normal", "delayed", "", "toString", "__proto__", "DROPPED"])(
    "refuses %o, including inherited property names",
    (name) => {
      expect(isFaultCase(name)).toBe(false);
    },
  );
});
