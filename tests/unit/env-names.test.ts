/**
 * The list of PAYPAL_EMULATOR_* variables PayPal Emulator reads, and the
 * filter the boot uses to name any other one (lib/env-names.mjs, #1221).
 *
 * Whether the list matches what the code reads is check:docs' job (check
 * `env-known`, tests/unit/check-docs.test.ts); this file pins the filter.
 */
import { describe, expect, it } from "vitest";

import {
  PAYPAL_EMULATOR_ENV_NAMES,
  unknownPayPalEmulatorVars,
} from "@/lib/env-names.mjs";

describe("unknownPayPalEmulatorVars", () => {
  it("names a misspelled variable", () => {
    expect(
      unknownPayPalEmulatorVars({ PAYPAL_EMULATOR_FORWAD_URL: "x" }),
    ).toEqual(["PAYPAL_EMULATOR_FORWAD_URL"]);
    expect(
      unknownPayPalEmulatorVars({ PAYPAL_EMULATOR_TRUSTED_HOST: "10.0.2.2" }),
    ).toEqual(["PAYPAL_EMULATOR_TRUSTED_HOST"]);
  });

  it("is quiet about every name the code reads", () => {
    const known = Object.fromEntries(
      PAYPAL_EMULATOR_ENV_NAMES.map((name) => [name, "1"]),
    );
    expect(unknownPayPalEmulatorVars(known)).toEqual([]);
  });

  it("ignores variables without the prefix, and lowercase look-alikes", () => {
    // process.env is case-sensitive on Linux, so a lowercase name is not one
    // of PayPal Emulator's and setting it changes nothing to warn about.
    expect(
      unknownPayPalEmulatorVars({
        PATH: "/usr/bin",
        PAYPAL_ENVIRONMENT: "sandbox",
        PAYPAL_CLIENT_ID: "x",
        paypal_emulator_offline: "1",
      }),
    ).toEqual([]);
  });

  it("counts a name set to the empty string, and the bare prefix", () => {
    expect(
      unknownPayPalEmulatorVars({
        PAYPAL_EMULATOR_: "x",
        PAYPAL_EMULATOR_NOPE: "",
      }),
    ).toEqual(["PAYPAL_EMULATOR_", "PAYPAL_EMULATOR_NOPE"]);
  });

  it("skips a name whose value is undefined, and sorts what it reports", () => {
    expect(
      unknownPayPalEmulatorVars({
        PAYPAL_EMULATOR_ZED: "1",
        PAYPAL_EMULATOR_GONE: undefined,
        PAYPAL_EMULATOR_ALPHA: "1",
        PAYPAL_EMULATOR_OFFLINE: "1",
      }),
    ).toEqual(["PAYPAL_EMULATOR_ALPHA", "PAYPAL_EMULATOR_ZED"]);
  });

  it("keeps the list frozen, so nothing can add a name at runtime", () => {
    expect(Object.isFrozen(PAYPAL_EMULATOR_ENV_NAMES)).toBe(true);
    expect(PAYPAL_EMULATOR_ENV_NAMES).toContain(
      "PAYPAL_EMULATOR_TRUSTED_HOSTS",
    );
  });
});
