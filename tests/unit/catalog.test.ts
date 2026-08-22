/**
 * Unit tests for the pure catalog engine — normalization (multi-currency
 * fan-out, trials), deterministic id derivation, and the diff classification
 * that keeps immutable changes from being applied blindly.
 *
 * No server, no database: this is all pure functions.
 */
import { describe, expect, it } from "vitest";
import {
  defineCatalog,
  normalizeCatalog,
  CatalogError,
} from "@/lib/catalog/schema";
import {
  productIdForKey,
  offlinePlanId,
  isOfflinePlanId,
} from "@/lib/catalog/ids";
import {
  diffCatalog,
  hasPendingWork,
  type LiveState,
  type LivePlan,
} from "@/lib/catalog/diff";

const resolveOffline = (planKey: string, currency: string) =>
  offlinePlanId(planKey, currency);

const SAMPLE = defineCatalog({
  products: {
    "studio-pro": { name: "Studio Pro", type: "SERVICE", category: "SOFTWARE" },
  },
  plans: {
    "pro-monthly": {
      product: "studio-pro",
      name: "Pro — Monthly",
      interval: { unit: "MONTH", count: 1 },
      prices: { USD: 20, EUR: 19 },
      trial: { days: 14, price: 0 },
    },
    "pro-annual": {
      product: "studio-pro",
      name: "Pro — Annual",
      interval: { unit: "YEAR", count: 1 },
      prices: { USD: 200 },
    },
  },
});

describe("ids", () => {
  it("derives a stable, uppercase product id from a key", () => {
    expect(productIdForKey("studio-pro")).toBe("STUDIO_PRO");
  });

  it("rejects a product key that maps to fewer than 6 chars", () => {
    expect(() => productIdForKey("pro")).toThrow(CatalogError);
  });

  it("preserves digits, so tier2/tier3-style keys don't collide", () => {
    expect(productIdForKey("tier2-pro")).toBe("TIER2_PRO");
    expect(productIdForKey("tier3-pro")).toBe("TIER3_PRO");
  });

  it("derives a deterministic offline plan id per currency", () => {
    expect(offlinePlanId("pro-monthly", "USD")).toBe(
      "P-OFFLINE-PRO_MONTHLY-USD",
    );
    expect(isOfflinePlanId(offlinePlanId("pro-monthly", "EUR"))).toBe(true);
    expect(isOfflinePlanId("P-7K23456789")).toBe(false);
  });
});

describe("normalizeCatalog", () => {
  it("expands one plan per currency", () => {
    const n = normalizeCatalog(SAMPLE);
    const keys = n.plans.map((p) => p.key).sort();
    expect(keys).toEqual([
      "pro-annual@USD",
      "pro-monthly@EUR",
      "pro-monthly@USD",
    ]);
  });

  it("carries the trial and links the product id onto each plan", () => {
    const n = normalizeCatalog(SAMPLE);
    const monthlyUsd = n.plans.find((p) => p.key === "pro-monthly@USD")!;
    expect(monthlyUsd.trial).toEqual({ days: 14, price: 0 });
    expect(monthlyUsd.productId).toBe("STUDIO_PRO");
    expect(n.products[0].id).toBe("STUDIO_PRO");
  });

  it("rejects a non-ISO currency code", () => {
    expect(() =>
      normalizeCatalog({
        products: { "studio-pro": { name: "P" } },
        plans: {
          x: {
            product: "studio-pro",
            name: "X",
            interval: { unit: "MONTH" },
            prices: { dollars: 5 },
          },
        },
      }),
    ).toThrow(CatalogError);
  });

  it("rejects a negative price", () => {
    expect(() =>
      normalizeCatalog({
        products: { "studio-pro": { name: "P" } },
        plans: {
          x: {
            product: "studio-pro",
            name: "X",
            interval: { unit: "MONTH" },
            prices: { USD: -1 },
          },
        },
      }),
    ).toThrow(CatalogError);
  });

  it("rejects an unknown interval unit (runtime JSON, not just types)", () => {
    expect(() =>
      normalizeCatalog({
        products: { "studio-pro": { name: "P" } },
        plans: {
          x: {
            product: "studio-pro",
            name: "X",
            interval: { unit: "FORTNIGHT" as never },
            prices: { USD: 5 },
          },
        },
      }),
    ).toThrow(/interval unit/);
  });

  it("rejects an unknown product type and a malformed category", () => {
    expect(() =>
      normalizeCatalog({
        products: { "studio-pro": { name: "P", type: "BANANA" as never } },
        plans: {},
      }),
    ).toThrow(/type/);
    expect(() =>
      normalizeCatalog({
        products: { "studio-pro": { name: "P", category: "soft ware" } },
        plans: {},
      }),
    ).toThrow(/category/);
  });

  it("rejects non-positive trial days", () => {
    expect(() =>
      normalizeCatalog({
        products: { "studio-pro": { name: "P" } },
        plans: {
          x: {
            product: "studio-pro",
            name: "X",
            interval: { unit: "MONTH" },
            prices: { USD: 5 },
            trial: { days: 0 },
          },
        },
      }),
    ).toThrow(/trial days/);
  });

  it("rejects two product keys that collide to one PayPal id", () => {
    expect(() =>
      normalizeCatalog({
        products: {
          "studio-pro": { name: "A" },
          studio_pro: { name: "B" },
        },
        plans: {},
      }),
    ).toThrow(/map to the PayPal product id/);
  });
});

describe("defineCatalog validation", () => {
  it("rejects a plan referencing an unknown product", () => {
    expect(() =>
      defineCatalog({
        products: { "studio-pro": { name: "P" } },
        plans: {
          x: {
            product: "ghost",
            name: "X",
            interval: { unit: "MONTH" },
            prices: { USD: 5 },
          },
        },
      }),
    ).toThrow(CatalogError);
  });

  it("rejects a plan with no prices", () => {
    expect(() =>
      defineCatalog({
        products: { "studio-pro": { name: "P" } },
        plans: {
          x: {
            product: "studio-pro",
            name: "X",
            interval: { unit: "MONTH" },
            prices: {},
          },
        },
      }),
    ).toThrow(CatalogError);
  });
});

describe("diffCatalog", () => {
  const desired = normalizeCatalog(SAMPLE);

  function livePlanFor(
    planKey: string,
    currency: string,
    overrides: Partial<LivePlan> = {},
  ): LivePlan {
    const p = desired.plans.find((x) => x.key === `${planKey}@${currency}`)!;
    return {
      id: offlinePlanId(planKey, currency),
      name: p.name,
      status: "ACTIVE",
      price: p.price,
      currency: p.currency,
      interval: p.interval,
      intervalCount: p.intervalCount,
      ...(p.trial ? { trial: p.trial } : {}),
      ...overrides,
    };
  }

  it("creates everything against an empty environment", () => {
    const empty: LiveState = { products: [], plans: [] };
    const diff = diffCatalog(desired, empty, resolveOffline);
    expect(diff.summary.create).toBe(4); // 1 product + 3 plans
    expect(diff.blocked).toBe(false);
    expect(hasPendingWork(diff)).toBe(true);
  });

  it("is a no-op when the environment already matches", () => {
    const live: LiveState = {
      products: [{ id: "STUDIO_PRO", name: "Studio Pro" }],
      plans: [
        livePlanFor("pro-monthly", "USD"),
        livePlanFor("pro-monthly", "EUR"),
        livePlanFor("pro-annual", "USD"),
      ],
    };
    const diff = diffCatalog(desired, live, resolveOffline);
    expect(hasPendingWork(diff)).toBe(false);
    expect(diff.summary.create).toBe(0);
    expect(diff.summary.update).toBe(0);
  });

  it("detects an in-place price change as a mutable update", () => {
    const live: LiveState = {
      products: [{ id: "STUDIO_PRO", name: "Studio Pro" }],
      plans: [
        livePlanFor("pro-monthly", "USD", { price: 25 }), // was changed to 25
        livePlanFor("pro-monthly", "EUR"),
        livePlanFor("pro-annual", "USD"),
      ],
    };
    const diff = diffCatalog(desired, live, resolveOffline);
    expect(diff.summary.update).toBe(1);
    const change = diff.changes.find((c) => c.kind === "plan-price-update")!;
    expect(change.key).toBe("pro-monthly@USD");
    expect(change.from).toBe(25);
    expect(change.to).toBe(20);
    expect(diff.blocked).toBe(false);
  });

  it("blocks an immutable interval change instead of recreating", () => {
    const live: LiveState = {
      products: [{ id: "STUDIO_PRO", name: "Studio Pro" }],
      plans: [
        livePlanFor("pro-monthly", "USD"),
        livePlanFor("pro-monthly", "EUR"),
        livePlanFor("pro-annual", "USD", { interval: "MONTH" }), // was YEAR in catalog
      ],
    };
    const diff = diffCatalog(desired, live, resolveOffline);
    expect(diff.blocked).toBe(true);
    const blocked = diff.changes.find(
      (c) => c.kind === "plan-immutable-block",
    )!;
    expect(blocked.key).toBe("pro-annual@USD");
    expect(blocked.reason).toContain("interval");
  });

  it("blocks an immutable trial change", () => {
    const live: LiveState = {
      products: [{ id: "STUDIO_PRO", name: "Studio Pro" }],
      plans: [
        livePlanFor("pro-monthly", "USD", { trial: { days: 30, price: 0 } }),
        livePlanFor("pro-monthly", "EUR"),
        livePlanFor("pro-annual", "USD"),
      ],
    };
    const diff = diffCatalog(desired, live, resolveOffline);
    expect(diff.blocked).toBe(true);
    expect(
      diff.changes.some(
        (c) => c.kind === "plan-immutable-block" && c.reason?.includes("trial"),
      ),
    ).toBe(true);
  });

  it("flags a catalog-minted plan that the catalog no longer describes", () => {
    const live: LiveState = {
      products: [{ id: "STUDIO_PRO", name: "Studio Pro" }],
      plans: [
        livePlanFor("pro-monthly", "USD"),
        livePlanFor("pro-monthly", "EUR"),
        livePlanFor("pro-annual", "USD"),
        // A currency the catalog used to have, minted by us, now removed:
        {
          ...livePlanFor("pro-annual", "USD"),
          id: offlinePlanId("pro-annual", "GBP"),
        },
      ],
    };
    const diff = diffCatalog(desired, live, resolveOffline);
    expect(diff.summary.orphaned).toBe(1);
    expect(diff.orphaned[0].id).toBe(offlinePlanId("pro-annual", "GBP"));
  });

  it("ignores unmanaged (non-catalog) plans in the environment", () => {
    const live: LiveState = {
      products: [{ id: "STUDIO_PRO", name: "Studio Pro" }],
      plans: [
        livePlanFor("pro-monthly", "USD"),
        livePlanFor("pro-monthly", "EUR"),
        livePlanFor("pro-annual", "USD"),
        // A seeded/hand-made plan not minted by the catalog:
        {
          id: "P-7K23456789",
          name: "Legacy",
          status: "ACTIVE",
          price: 9,
          currency: "USD",
          interval: "MONTH",
          intervalCount: 1,
        },
      ],
    };
    const diff = diffCatalog(desired, live, resolveOffline);
    expect(diff.summary.orphaned).toBe(0);
    expect(hasPendingWork(diff)).toBe(false);
  });
});
