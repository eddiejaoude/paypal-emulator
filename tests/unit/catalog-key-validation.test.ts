/**
 * `components/dashboard/catalog/validation` — what the Catalog editor refuses
 * before a key becomes a product or a plan (#183, #288).
 *
 * The contract is a promise about two modules agreeing: the editor must
 * refuse exactly what the code generator would refuse, so the Add form can
 * never write a key that `paypal.catalog.ts` cannot express. That is why the
 * validator calls `productIdForKey` rather than restating its rules — a
 * second copy of "6 to 50 characters of [A-Z0-9_]" is a copy that drifts, and
 * the failure it produces lands mid-apply, against PayPal, with half a
 * catalog created.
 *
 * So the assertions here are about the JOIN: a key the id derivation rejects
 * comes back as the derivation's own message, and a key it accepts comes back
 * as null. `productIdForKey` is the real thing, not a stub, because a stub
 * would be asserting that this file knows PayPal's limits.
 */
import { describe, expect, it } from "vitest";
import {
  validatePlanKey,
  validateProductKey,
} from "@/components/dashboard/catalog/validation";
import type { CatalogInput } from "@/lib/catalog/schema";

/** A catalog holding one product and one plan, both already taken. */
const CATALOG: CatalogInput = {
  products: { starter: { name: "Starter" } },
  plans: {
    "starter-monthly": {
      product: "starter",
      name: "Starter monthly",
      interval: { unit: "MONTH" },
      prices: { USD: 10 },
    },
  },
};

describe("validateProductKey", () => {
  it("accepts a key that is free and expressible", () => {
    expect(validateProductKey(CATALOG, "premium")).toBeNull();
  });

  it("refuses a key the catalog already holds", () => {
    // Named, not "already exists": the editor lists several keys, so the
    // message has to say which one collided.
    expect(validateProductKey(CATALOG, "starter")).toBe(
      '"starter" already exists.',
    );
  });

  it("refuses a key the product id derivation cannot express, in its words", () => {
    // Below PayPal's 6-character minimum after the [A-Z0-9_] mapping. The
    // message is the derivation's, which is the whole point of calling it.
    const refusal = validateProductKey(CATALOG, "pro");

    expect(refusal).toContain('becomes "PRO"');
    expect(refusal).toContain("6-character minimum");
  });

  it("refuses a key longer than the id limit", () => {
    const refusal = validateProductKey(CATALOG, "p".repeat(51));

    expect(refusal).toContain("50-character limit");
  });

  it("accepts a key at the shortest expressible length", () => {
    // Six characters exactly: one side of the limit the case above is on the
    // other side of.
    expect(validateProductKey(CATALOG, "pro-tv")).toBeNull();
    expect(validateProductKey(CATALOG, "p".repeat(50))).toBeNull();
  });
});

describe("validatePlanKey", () => {
  it("accepts a free key and refuses one the catalog holds", () => {
    // Plan keys carry no PayPal id derivation: an offline plan id is derived
    // from the key AND its currency (`OFFLINE_PLAN_PREFIX`), and a live one
    // comes back from PayPal, so collision is the only rule there is.
    expect(validatePlanKey(CATALOG, "premium-annual")).toBeNull();
    expect(validatePlanKey(CATALOG, "starter-monthly")).toBe(
      '"starter-monthly" already exists.',
    );
  });

  it("accepts a plan key that would be refused as a product key", () => {
    // The asymmetry is deliberate, and this is the case that proves the two
    // validators are not one function with a different message.
    expect(validatePlanKey(CATALOG, "pro")).toBeNull();
    expect(validateProductKey(CATALOG, "pro")).not.toBeNull();
  });
});
