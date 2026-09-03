/**
 * Setup wizard credential checks — the bugs this guards against.
 *
 * 1. The step-3 gate was `length > 0`, so `x` / `y` walked to the last step
 *    and the wizard printed `PAYPAL_CLIENT_ID=x` as if that were a credential.
 *    The gate now wants a plausible SHAPE — long enough, unbroken — without
 *    hard-coding 80 characters, because PayPal has changed those lengths
 *    before and a wizard that refuses a valid credential is worse than one
 *    that accepts a short one.
 *
 * 2. The probe reported the SERVER's env and nothing else, so credentials left
 *    over from an earlier session lit up the green "you're ready to go" banner
 *    for a .env.local that had never been saved. The verdict now reconciles
 *    the two sides, and the disagreement is its own state.
 *
 * The secret takes no part in the comparison: `reconcileProbe` accepts only a
 * client id, so there is no signature by which a secret could be sent.
 */

import { describe, expect, it } from "vitest";
import {
  MIN_CREDENTIAL_LENGTH,
  clientIdFingerprint,
  credentialLooksPlausible,
  credentialShapeHint,
  reconcileProbe,
} from "@/lib/setup-credentials";

/** Shaped like a real sandbox client id: 80 unbroken characters. */
const REAL_ID = "A".repeat(40) + "b".repeat(39) + "_";
const OTHER_ID = "Z".repeat(40) + "y".repeat(39) + "_";

describe("credential shape", () => {
  it("refuses the single characters the old gate accepted", () => {
    expect(credentialLooksPlausible("x")).toBe(false);
    expect(credentialLooksPlausible("y")).toBe(false);
    expect(credentialShapeHint("x", "clientId")).toContain("too short");
    expect(credentialShapeHint("y", "clientSecret")).toContain("too short");
  });

  it("names the field it is complaining about", () => {
    expect(credentialShapeHint("x", "clientId")).toContain("Client ID");
    expect(credentialShapeHint("x", "clientSecret")).toContain("Client Secret");
    // The hint gives the real ballpark without the gate enforcing it
    expect(credentialShapeHint("x", "clientId")).toContain("80 characters");
  });

  it("says nothing about an untouched field", () => {
    expect(credentialShapeHint("", "clientId")).toBeNull();
    expect(credentialShapeHint("   ", "clientSecret")).toBeNull();
    // …but empty still cannot proceed
    expect(credentialLooksPlausible("")).toBe(false);
    expect(credentialLooksPlausible("   ")).toBe(false);
  });

  it("accepts a plausible value well short of PayPal's current length", () => {
    const twentyFive = "a".repeat(25);
    expect(twentyFive).toHaveLength(25);
    expect(credentialLooksPlausible(twentyFive)).toBe(true);
    expect(credentialShapeHint(twentyFive, "clientId")).toBeNull();
    expect(credentialLooksPlausible(REAL_ID)).toBe(true);
  });

  it("gates exactly at the documented minimum, not one either side", () => {
    expect(MIN_CREDENTIAL_LENGTH).toBe(20);
    expect(credentialLooksPlausible("a".repeat(19))).toBe(false);
    expect(credentialLooksPlausible("a".repeat(20))).toBe(true);
  });

  it("rejects whitespace inside the value and explains why", () => {
    const broken = `${"a".repeat(20)} ${"b".repeat(20)}`;
    expect(credentialLooksPlausible(broken)).toBe(false);
    expect(credentialShapeHint(broken, "clientId")).toContain("space");
    // A newline from a sloppy paste counts as whitespace too
    expect(
      credentialLooksPlausible(`${"a".repeat(20)}\n${"b".repeat(20)}`),
    ).toBe(false);
  });

  it("forgives whitespace around the value, which every paste carries", () => {
    expect(credentialLooksPlausible(`  ${REAL_ID}\n`)).toBe(true);
    expect(credentialShapeHint(`  ${REAL_ID}\n`, "clientId")).toBeNull();
  });
});

describe("client id fingerprint", () => {
  it("carries no usable credential — length plus a short window", () => {
    const print = clientIdFingerprint(REAL_ID);
    expect(print).not.toBeNull();
    expect(print).not.toContain(REAL_ID);
    expect(print).toContain("80");
    // Everything between the first six and last four characters is gone
    expect(print!.length).toBeLessThan(REAL_ID.length);
  });

  it("is stable across the whitespace a paste adds", () => {
    expect(clientIdFingerprint(`  ${REAL_ID}\n`)).toBe(
      clientIdFingerprint(REAL_ID),
    );
  });

  it("separates a truncated paste from the full id", () => {
    expect(clientIdFingerprint(REAL_ID.slice(0, 40))).not.toBe(
      clientIdFingerprint(REAL_ID),
    );
  });

  it("has nothing to describe when there is no id", () => {
    expect(clientIdFingerprint("")).toBeNull();
    expect(clientIdFingerprint("   ")).toBeNull();
  });
});

describe("probe reconciliation", () => {
  const serverWith = (id: string) => ({
    hasCredentials: id.length > 0,
    clientIdFingerprint: clientIdFingerprint(id),
  });

  it("reports missing when the server has no credentials", () => {
    expect(reconcileProbe(serverWith(""), REAL_ID)).toBe("missing");
    // Even with nothing typed either — the server is what the step asks about
    expect(reconcileProbe(serverWith(""), "")).toBe("missing");
  });

  it("reports detected when the server picked up what was typed", () => {
    expect(reconcileProbe(serverWith(REAL_ID), REAL_ID)).toBe("detected");
    expect(reconcileProbe(serverWith(REAL_ID), `  ${REAL_ID}\n`)).toBe(
      "detected",
    );
  });

  it("reports a mismatch when the server has a different id", () => {
    expect(reconcileProbe(serverWith(OTHER_ID), REAL_ID)).toBe("mismatch");
  });

  it("catches the truncated paste the old probe called ready", () => {
    expect(reconcileProbe(serverWith(REAL_ID.slice(0, 40)), REAL_ID)).toBe(
      "mismatch",
    );
  });

  it("trusts the server when the wizard has nothing to contradict it", () => {
    // Arriving at step 3 without typing (the "already configured" path) must
    // not accuse a correctly configured server of a mismatch.
    expect(reconcileProbe(serverWith(REAL_ID), "")).toBe("detected");
    expect(
      reconcileProbe(
        { hasCredentials: true, clientIdFingerprint: null },
        REAL_ID,
      ),
    ).toBe("detected");
  });
});
