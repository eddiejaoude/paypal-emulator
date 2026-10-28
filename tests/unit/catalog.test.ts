/**
 * Unit tests for the pure catalog engine — normalization (multi-currency
 * fan-out, trials), deterministic id derivation, and the diff classification
 * that keeps immutable changes from being applied blindly.
 *
 * No server, no database: this is all pure functions.
 */
import { describe, expect, it } from "vitest";
import { SAMPLE_PLANS } from "@/lib/sample-ids";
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
import { at } from "../support/at";

const resolveOffline = (planKey: string, currency: string) =>
  offlinePlanId(planKey, currency);

const SAMPLE = defineCatalog({
  products: {
    "acme-pro": { name: "Acme Pro", type: "SERVICE", category: "SOFTWARE" },
  },
  plans: {
    "pro-monthly": {
      product: "acme-pro",
      name: "Pro monthly",
      interval: { unit: "MONTH", count: 1 },
      prices: { USD: 20, EUR: 19 },
      trial: { days: 14, price: 0 },
    },
    "pro-annual": {
      product: "acme-pro",
      name: "Pro annual",
      interval: { unit: "YEAR", count: 1 },
      prices: { USD: 200 },
    },
  },
});

describe("ids", () => {
  it("derives a stable, uppercase product id from a key", () => {
    expect(productIdForKey("acme-pro")).toBe("ACME_PRO");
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
    expect(isOfflinePlanId(SAMPLE_PLANS.proMonthly)).toBe(false);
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
    expect(monthlyUsd.productId).toBe("ACME_PRO");
    expect(at(n.products, 0).id).toBe("ACME_PRO");
  });

  it("rejects a non-ISO currency code", () => {
    expect(() =>
      normalizeCatalog({
        products: { "acme-pro": { name: "P" } },
        plans: {
          x: {
            product: "acme-pro",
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
        products: { "acme-pro": { name: "P" } },
        plans: {
          x: {
            product: "acme-pro",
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
        products: { "acme-pro": { name: "P" } },
        plans: {
          x: {
            product: "acme-pro",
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
        products: { "acme-pro": { name: "P", type: "BANANA" as never } },
        plans: {},
      }),
    ).toThrow(/type/);
    expect(() =>
      normalizeCatalog({
        products: { "acme-pro": { name: "P", category: "soft ware" } },
        plans: {},
      }),
    ).toThrow(/category/);
  });

  it("rejects non-positive trial days", () => {
    expect(() =>
      normalizeCatalog({
        products: { "acme-pro": { name: "P" } },
        plans: {
          x: {
            product: "acme-pro",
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
          "acme-pro": { name: "A" },
          acme_pro: { name: "B" },
        },
        plans: {},
      }),
    ).toThrow(/map to the PayPal product id/);
  });
});

/**
 * The decimal places a price may carry come from its currency (#839): two for
 * most codes, none for HUF, JPY and TWD (PayPal's currency codes page). A
 * finer price used to be rounded on the way out by `toFixed(2)` and never
 * match the declared one again, so apply repriced the plan on every run.
 */
describe("normalizeCatalog price decimals", () => {
  /** A one-plan catalog priced in one currency, with an optional trial. */
  function pricedCatalog(
    currency: string,
    price: number,
    trial?: { days: number; price?: number },
  ) {
    return {
      products: { "acme-pro": { name: "P" } },
      plans: {
        team: {
          product: "acme-pro",
          name: "Team",
          interval: { unit: "MONTH" as const },
          prices: { [currency]: price },
          ...(trial ? { trial } : {}),
        },
      },
    };
  }

  it.each([
    ["USD", 19.99],
    ["JPY", 1000],
    ["HUF", 4990],
    ["TWD", 300],
    ["EUR", 0.01],
  ])(
    "happy path: parses %s %s, within the currency's decimals",
    (currency, price) => {
      const n = normalizeCatalog(pricedCatalog(currency, price));
      expect(at(n.plans, 0)).toMatchObject({ currency, price });
    },
  );

  it.each([
    [
      "USD",
      19.999,
      'Plan "team" has price 19.999 for USD: USD allows 2 decimal places.',
    ],
    [
      "EUR",
      0.001,
      'Plan "team" has price 0.001 for EUR: EUR allows 2 decimal places.',
    ],
    [
      "JPY",
      1000.5,
      'Plan "team" has price 1000.5 for JPY: JPY allows no decimal places.',
    ],
    [
      "HUF",
      0.1,
      'Plan "team" has price 0.1 for HUF: HUF allows no decimal places.',
    ],
  ])(
    "boundary: refuses %s %s, one decimal past the currency's exponent",
    (currency, price, message) => {
      expect(() => normalizeCatalog(pricedCatalog(currency, price))).toThrow(
        new CatalogError(message),
      );
    },
  );

  it.each([
    [
      "USD",
      4.999,
      'Plan "team" has trial price 4.999 for USD: USD allows 2 decimal places.',
    ],
    [
      "JPY",
      4.99,
      'Plan "team" has trial price 4.99 for JPY: JPY allows no decimal places.',
    ],
  ])(
    "boundary: refuses a %s trial price of %s, past the currency's exponent",
    (currency, trialPrice, message) => {
      expect(() =>
        normalizeCatalog(
          pricedCatalog(currency, 1000, { days: 7, price: trialPrice }),
        ),
      ).toThrow(new CatalogError(message));
    },
  );

  it("boundary: refuses a shared trial price one of the plan's currencies cannot hold", () => {
    // One trial price serves every currency of the plan, so 4.99 is fine for
    // USD and still refused for the JPY copy of the same plan.
    expect(() =>
      normalizeCatalog({
        products: { "acme-pro": { name: "P" } },
        plans: {
          team: {
            product: "acme-pro",
            name: "Team",
            interval: { unit: "MONTH" },
            prices: { USD: 20, JPY: 3000 },
            trial: { days: 7, price: 4.99 },
          },
        },
      }),
    ).toThrow(/trial price 4\.99 for JPY: JPY allows no decimal places/);
  });

  it.each(["USD", "JPY"])(
    "boundary: a %s price of 0 and a trial price of 0 still parse",
    (currency) => {
      const n = normalizeCatalog(
        pricedCatalog(currency, 0, { days: 14, price: 0 }),
      );
      expect(at(n.plans, 0)).toMatchObject({
        price: 0,
        trial: { days: 14, price: 0 },
      });
    },
  );
});

describe("defineCatalog validation", () => {
  it("rejects a plan referencing an unknown product", () => {
    expect(() =>
      defineCatalog({
        products: { "acme-pro": { name: "P" } },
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
        products: { "acme-pro": { name: "P" } },
        plans: {
          x: {
            product: "acme-pro",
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

  /**
   * A live plan that matches the catalog exactly — the baseline every drift
   * case perturbs with `overrides`. It reports description and product_id, as
   * PayPal's plan API does, so the mutable/immutable classification of those
   * two fields is exercised rather than skipped as "not reported".
   */
  function livePlanFor(
    planKey: string,
    currency: string,
    overrides: Partial<LivePlan> = {},
  ): LivePlan {
    const p = desired.plans.find((x) => x.key === `${planKey}@${currency}`)!;
    return {
      id: offlinePlanId(planKey, currency),
      name: p.name,
      description: p.description,
      status: "ACTIVE",
      price: { amount: p.price, currency: p.currency },
      interval: p.interval,
      intervalCount: p.intervalCount,
      productId: p.productId,
      ...(p.trial ? { trial: p.trial } : {}),
      ...overrides,
    };
  }

  /** The three-plan live state the sample catalog is in sync with. */
  function inSyncPlans(overrides: Partial<LivePlan> = {}): LivePlan[] {
    return [
      livePlanFor("pro-monthly", "USD", overrides),
      livePlanFor("pro-monthly", "EUR"),
      livePlanFor("pro-annual", "USD"),
    ];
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
      products: [{ id: "ACME_PRO", name: "Acme Pro" }],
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
      products: [{ id: "ACME_PRO", name: "Acme Pro" }],
      plans: [
        livePlanFor("pro-monthly", "USD", {
          price: { amount: 25, currency: "USD" }, // was changed to 25
        }),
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

  it("boundary: a live plan with no fixed price is a price to set, not a match or a move from 0 (#890)", () => {
    const live: LiveState = {
      products: [{ id: "ACME_PRO", name: "Acme Pro" }],
      plans: inSyncPlans({ price: null }),
    };
    const diff = diffCatalog(desired, live, resolveOffline);
    expect(diff.summary.update).toBe(1);
    const change = diff.changes.find((c) => c.kind === "plan-price-update")!;
    expect(change.key).toBe("pro-monthly@USD");
    expect(change.from).toBeNull();
    expect(change.to).toBe(20);
    expect(change.detail).toBe("no fixed price → 20.00 USD (same id)");
  });

  it("detects a renamed plan as a PATCHable update, not a no-op", () => {
    const live: LiveState = {
      products: [{ id: "ACME_PRO", name: "Acme Pro" }],
      plans: inSyncPlans({ name: "Pro (old name)" }),
    };
    const diff = diffCatalog(desired, live, resolveOffline);
    expect(diff.summary.update).toBe(1);
    expect(diff.blocked).toBe(false);
    const change = diff.changes.find((c) => c.kind === "plan-update")!;
    expect(change.key).toBe("pro-monthly@USD");
    expect(change.fields).toEqual([
      { field: "name", from: "Pro (old name)", to: "Pro monthly" },
    ]);
    expect(change.summary).toContain("update name of pro-monthly@USD");
  });

  it("detects a description edit, and both fields together", () => {
    const descOnly = diffCatalog(
      desired,
      {
        products: [{ id: "ACME_PRO", name: "Acme Pro" }],
        plans: inSyncPlans({ description: "stale copy" }),
      },
      resolveOffline,
    );
    expect(
      descOnly.changes.find((c) => c.kind === "plan-update")!.fields,
    ).toEqual([{ field: "description", from: "stale copy", to: "" }]);

    const both = diffCatalog(
      desired,
      {
        products: [{ id: "ACME_PRO", name: "Acme Pro" }],
        plans: inSyncPlans({ name: "Old", description: "stale copy" }),
      },
      resolveOffline,
    );
    const change = both.changes.find((c) => c.kind === "plan-update")!;
    expect(change.fields?.map((f) => f.field)).toEqual(["name", "description"]);
    // One PATCH, one change — not two rows for one plan.
    expect(both.summary.update).toBe(1);
    expect(change.summary).toContain("name and description");
  });

  it("ignores a description the API didn't report", () => {
    // fetchCatalogPlans omits the field when PayPal sends none; "unknown"
    // must never read as "the developer cleared it".
    const live: LiveState = {
      products: [{ id: "ACME_PRO", name: "Acme Pro" }],
      plans: inSyncPlans().map(({ description: _drop, ...rest }) => rest),
    };
    const diff = diffCatalog(desired, live, resolveOffline);
    expect(hasPendingWork(diff)).toBe(false);
  });

  it("treats a live plan that isn't ACTIVE as drift, with an activate action", () => {
    const live: LiveState = {
      products: [{ id: "ACME_PRO", name: "Acme Pro" }],
      plans: inSyncPlans({ status: "INACTIVE" }),
    };
    const diff = diffCatalog(desired, live, resolveOffline);
    expect(hasPendingWork(diff)).toBe(true);
    expect(diff.blocked).toBe(false);
    expect(diff.summary.update).toBe(1);
    const change = diff.changes.find((c) => c.kind === "plan-activate")!;
    expect(change.id).toBe(offlinePlanId("pro-monthly", "USD"));
    expect(change.liveStatus).toBe("INACTIVE");
    expect(change.summary).toContain("activate plan pro-monthly@USD");
    expect(change.summary).toContain("INACTIVE");
  });

  it("reactivates AND repairs a plan that is inactive, renamed and repriced", () => {
    const live: LiveState = {
      products: [{ id: "ACME_PRO", name: "Acme Pro" }],
      plans: inSyncPlans({
        status: "CREATED",
        name: "Old",
        price: { amount: 25, currency: "USD" },
      }),
    };
    const diff = diffCatalog(desired, live, resolveOffline);
    const kinds = diff.changes
      .filter((c) => c.key === "pro-monthly@USD")
      .map((c) => c.kind);
    // Activate first: patching and repricing a plan nobody can subscribe to
    // would leave it unsellable.
    expect(kinds).toEqual([
      "plan-activate",
      "plan-update",
      "plan-price-update",
    ]);
    expect(diff.summary.update).toBe(3);
    expect(diff.summary.noop).toBe(3); // the product + the two other plans
  });

  it("blocks a plan pointed at a different product — a move needs a new plan", () => {
    const live: LiveState = {
      products: [{ id: "ACME_PRO", name: "Acme Pro" }],
      plans: inSyncPlans({ productId: "LEGACY_PRO" }),
    };
    const diff = diffCatalog(desired, live, resolveOffline);
    expect(diff.blocked).toBe(true);
    const blocked = diff.changes.find(
      (c) => c.kind === "plan-immutable-block",
    )!;
    expect(blocked.key).toBe("pro-monthly@USD");
    expect(blocked.reason).toBe("product LEGACY_PRO → ACME_PRO");
    expect(blocked.detail).toMatch(/new plan/);
    // The move blocks INSTEAD of being applied — no update is emitted for it.
    expect(
      diff.changes.some(
        (c) => c.key === "pro-monthly@USD" && c.kind !== "plan-immutable-block",
      ),
    ).toBe(false);
  });

  it("doesn't invent a product move when the API omits product_id", () => {
    const live: LiveState = {
      products: [{ id: "ACME_PRO", name: "Acme Pro" }],
      plans: inSyncPlans().map(({ productId: _drop, ...rest }) => rest),
    };
    const diff = diffCatalog(desired, live, resolveOffline);
    expect(diff.blocked).toBe(false);
    expect(hasPendingWork(diff)).toBe(false);
  });

  it("blocks an immutable interval change instead of recreating", () => {
    const live: LiveState = {
      products: [{ id: "ACME_PRO", name: "Acme Pro" }],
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
      products: [{ id: "ACME_PRO", name: "Acme Pro" }],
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
      products: [{ id: "ACME_PRO", name: "Acme Pro" }],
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
    expect(at(diff.orphaned, 0).id).toBe(offlinePlanId("pro-annual", "GBP"));
  });

  it("ignores unmanaged (non-catalog) plans in the environment", () => {
    const live: LiveState = {
      products: [{ id: "ACME_PRO", name: "Acme Pro" }],
      plans: [
        livePlanFor("pro-monthly", "USD"),
        livePlanFor("pro-monthly", "EUR"),
        livePlanFor("pro-annual", "USD"),
        // A seeded/hand-made plan not minted by the catalog:
        {
          id: SAMPLE_PLANS.proMonthly,
          name: "Legacy",
          status: "ACTIVE",
          price: { amount: 9, currency: "USD" },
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

/**
 * A price that was applied reads back equal to itself (#839): the live side
 * is what PayPal answers, a decimal string parsed back with parseFloat, and
 * both the regular and the trial price compare in the currency's minor units.
 */
describe("diffCatalog price comparison in minor units", () => {
  const desired = normalizeCatalog({
    products: { "acme-pro": { name: "Acme Pro" } },
    plans: {
      team: {
        product: "acme-pro",
        name: "Team",
        interval: { unit: "MONTH" },
        prices: { USD: 19.99 },
        trial: { days: 7, price: 4.99 },
      },
      "team-yen": {
        product: "acme-pro",
        name: "Team yen",
        interval: { unit: "MONTH" },
        prices: { JPY: 1000 },
      },
    },
  });

  /** The live state PayPal holds once both plans were applied, as read back. */
  function liveFromWire(wire: {
    usd: string;
    usdTrial: string;
    jpy: string;
  }): LiveState {
    const base = {
      status: "ACTIVE",
      interval: "MONTH" as const,
      intervalCount: 1,
      productId: "ACME_PRO",
    };
    return {
      products: [{ id: "ACME_PRO", name: "Acme Pro" }],
      plans: [
        {
          ...base,
          id: offlinePlanId("team", "USD"),
          name: "Team",
          price: { amount: Number.parseFloat(wire.usd), currency: "USD" },
          trial: { days: 7, price: Number.parseFloat(wire.usdTrial) },
        },
        {
          ...base,
          id: offlinePlanId("team-yen", "JPY"),
          name: "Team yen",
          price: { amount: Number.parseFloat(wire.jpy), currency: "JPY" },
        },
      ],
    };
  }

  it('happy path: USD 19.99 with a 4.99 trial and JPY 1000 diff as unchanged against "19.99", "4.99" and "1000"', () => {
    const diff = diffCatalog(
      desired,
      liveFromWire({ usd: "19.99", usdTrial: "4.99", jpy: "1000" }),
      resolveOffline,
    );
    expect(diff.blocked).toBe(false);
    expect(hasPendingWork(diff)).toBe(false);
  });

  it('boundary: a JPY plan read back as "1000.00" is still 1000 yen', () => {
    // What the offline emulator answers today: its plan cycles render every
    // currency with two decimals (lib/emulator/wire.ts money(), through
    // handlers/plans.ts storedCycle), tracked in #877. The comparison must
    // not depend on the trailing zeros either way.
    const diff = diffCatalog(
      desired,
      liveFromWire({ usd: "19.99", usdTrial: "4.99", jpy: "1000.00" }),
      resolveOffline,
    );
    expect(hasPendingWork(diff)).toBe(false);
  });

  it("boundary: a trial price with float noise is not a trial change", () => {
    // 0.1 + 0.2 is 0.30000000000000004: the strict `!==` the trial compare
    // used read that as a different price and blocked the plan as needing a
    // revise. Minor units make it 30 cents either way.
    const trialDesired = normalizeCatalog({
      products: { "acme-pro": { name: "Acme Pro" } },
      plans: {
        team: {
          product: "acme-pro",
          name: "Team",
          interval: { unit: "MONTH" },
          prices: { USD: 19.99 },
          trial: { days: 7, price: 0.3 },
        },
      },
    });
    const live = liveFromWire({ usd: "19.99", usdTrial: "0", jpy: "1000" });
    const usdPlan = at(live.plans, 0);
    const diff = diffCatalog(
      trialDesired,
      {
        products: live.products,
        plans: [{ ...usdPlan, trial: { days: 7, price: 0.1 + 0.2 } }],
      },
      resolveOffline,
    );
    expect(diff.blocked).toBe(false);
    expect(hasPendingWork(diff)).toBe(false);
  });

  it("boundary: a trial one cent away is still a trial change, named in the currency's decimals", () => {
    const diff = diffCatalog(
      desired,
      liveFromWire({ usd: "19.99", usdTrial: "4.98", jpy: "1000" }),
      resolveOffline,
    );
    expect(diff.blocked).toBe(true);
    const block = diff.changes.find((c) => c.kind === "plan-immutable-block");
    expect(block?.reason).toBe("trial 7d @ 4.98 → 7d @ 4.99");
  });

  it.each([
    ["USD", "19.98", "team@USD", "19.98 → 19.99 USD (same id)"],
    ["JPY", "1001", "team-yen@JPY", "1001 → 1000 JPY (same id)"],
  ])(
    "boundary: a %s price one minor unit away (%s) is a price update",
    (_currency, livePrice, key, detail) => {
      const diff = diffCatalog(
        desired,
        liveFromWire({
          usd: key === "team@USD" ? livePrice : "19.99",
          usdTrial: "4.99",
          jpy: key === "team-yen@JPY" ? livePrice : "1000",
        }),
        resolveOffline,
      );
      const updates = diff.changes.filter(
        (c) => c.kind === "plan-price-update",
      );
      expect(updates).toHaveLength(1);
      expect(at(updates, 0)).toMatchObject({ key, detail });
    },
  );
});
