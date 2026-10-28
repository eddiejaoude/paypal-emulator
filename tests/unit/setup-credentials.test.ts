/**
 * The add-profile form's shape checks — the whole of PayPal Emulator's client-side
 * pre-flight, and the bugs it guards against.
 *
 * 1. The wizard's step gate was `length > 0`, so `x` / `y` walked to the
 *    last step and PayPal Emulator took them for a credential. The gate wants a
 *    plausible SHAPE — long enough, unbroken — without hard-coding 80
 *    characters, because PayPal has changed those lengths before and a form
 *    that refuses a valid credential is worse than one that accepts a short
 *    one.
 *
 * 2. PayPal Emulator used to answer "are these credentials good?" itself, by probing
 *    the server's own environment. It cannot any more and must not try:
 *    `saveCredentialProfile` runs a real sandbox token exchange before it
 *    persists anything, and PayPal's answer is the only verdict there is.
 *    Everything in this module is a HINT — it decides nothing, it only stops a
 *    round trip being spent on an obvious mis-paste. The tests below say so
 *    explicitly, because a future "helpful" addition here would be a second
 *    source of truth about a credential.
 *
 * The module is also client-safe by construction: no `server-only` fence, no
 * `process.env`, no state. That is what lets the Client Component form, the
 * first-run wizard and Settings share one copy of the rules.
 */

import { describe, expect, it } from "vitest";
import {
  MAX_PROFILE_LABEL,
  MIN_CREDENTIAL_LENGTH,
  credentialLooksPlausible,
  credentialShapeHint,
} from "@/lib/setup-credentials";

/** Shaped like a real sandbox client id: 80 unbroken characters. */
const REAL_ID = "A".repeat(40) + "b".repeat(39) + "_";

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
    // The hint gives the real ballpark without the gate enforcing it.
    expect(credentialShapeHint("x", "clientId")).toContain("80 characters");
  });

  it("says nothing about an untouched field", () => {
    expect(credentialShapeHint("", "clientId")).toBeNull();
    expect(credentialShapeHint("   ", "clientSecret")).toBeNull();
    // …but empty still cannot proceed.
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
    // The hint and the gate agree on the boundary: a field the form lets
    // through must never still be wearing a complaint.
    expect(credentialShapeHint("a".repeat(19), "clientId")).toContain(
      "too short",
    );
    expect(credentialShapeHint("a".repeat(20), "clientId")).toBeNull();
  });

  it("rejects whitespace inside the value and explains why", () => {
    const broken = `${"a".repeat(20)} ${"b".repeat(20)}`;
    expect(credentialLooksPlausible(broken)).toBe(false);
    expect(credentialShapeHint(broken, "clientId")).toContain("space");
    // A newline or a tab from a sloppy paste counts as whitespace too, and
    // both are long enough to clear the length gate on their own.
    for (const whitespace of ["\n", "\t", "\r"]) {
      const value = `${"a".repeat(20)}${whitespace}${"b".repeat(20)}`;
      expect(credentialLooksPlausible(value)).toBe(false);
      expect(credentialShapeHint(value, "clientSecret")).toContain("space");
    }
  });

  it("forgives whitespace around the value, which every paste carries", () => {
    expect(credentialLooksPlausible(`  ${REAL_ID}\n`)).toBe(true);
    expect(credentialShapeHint(`  ${REAL_ID}\n`, "clientId")).toBeNull();
    // Trimming is what the developer meant, so the length gate is applied to
    // the trimmed value: padding must not smuggle a short paste through.
    expect(credentialLooksPlausible(`   ${"a".repeat(19)}   `)).toBe(false);
  });
});

describe("the shape check is a hint, not a verdict", () => {
  it("passes a well-formed pair that PayPal will certainly refuse", () => {
    // 80 unbroken characters of nonsense. PayPal Emulator cannot tell this from a real
    // credential and must not pretend to: the token exchange in
    // saveCredentialProfile is the gate, and its 401 is the answer the
    // developer gets. A local check that started returning false here would
    // block a valid credential the day PayPal changed its id format.
    const nonsense = "-".repeat(80);
    expect(credentialLooksPlausible(nonsense)).toBe(true);
    expect(credentialShapeHint(nonsense, "clientId")).toBeNull();
    expect(credentialShapeHint(nonsense, "clientSecret")).toBeNull();
  });

  it("judges a Live credential exactly as it judges a Sandbox one", () => {
    // Sandbox and Live client ids are the same shape — telling them apart is
    // precisely what PayPal's sandbox 401 is for. Anything here that claimed
    // to know would be wrong in the direction that silently blocks a good
    // credential.
    const live = `A${"L".repeat(79)}`;
    const sandbox = `A${"S".repeat(79)}`;
    expect(credentialShapeHint(live, "clientId")).toBe(
      credentialShapeHint(sandbox, "clientId"),
    );
    expect(credentialLooksPlausible(live)).toBe(
      credentialLooksPlausible(sandbox),
    );
  });
});

describe("the profile label cap", () => {
  it("is a name for a sandbox app, not prose", () => {
    // Shared with the server-side store, which truncates to this. A form
    // maxLength that drifted from it would let a developer type a label and
    // watch it silently lose its tail on save.
    expect(MAX_PROFILE_LABEL).toBe(40);
  });
});
