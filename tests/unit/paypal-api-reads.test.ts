/**
 * The READ side of lib/paypal-api.ts: how a PayPal answer becomes the object
 * PayPal Emulator compares, shows and decides on. The mutating half is pinned by
 * paypal-api-mutators.test.ts, and the plans QUERY by
 * billing-plans-query.test.ts; what neither covers is the parsing, the
 * pagination cap, and the two error paths that a caller reads as an answer.
 *
 * These are the failures that do not look like failures:
 *
 *   * `toLivePlan` feeds the catalog diff. A trial window parsed with the
 *     wrong multiplier, a price that comes back `NaN`, or a description
 *     invented where PayPal sent none, all read as "the developer changed
 *     something" and apply then writes a change nobody asked for.
 *   * `fetchCatalogPlanById` answers `null` for a plan PayPal does not have.
 *     That null is what apply uses to decide CREATE, so a 500 swallowed into
 *     it mints a duplicate plan against a live catalog (lib/paypal-api.ts:941-946).
 *   * `fetchAllPages` stops at ten pages. Truncating quietly would report a
 *     resource that exists as missing, which is the same duplicate.
 *   * A balance PayPal did not send is UNKNOWN, and an unknown balance
 *     rendered as `0` tells a developer their sandbox is empty.
 *
 * `fetch` is stubbed; the module under test is not. lib/env is mocked away
 * because it resolves the API base off the real filesystem, the same seam
 * paypal-api-mutators.test.ts uses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { at } from "../support/at";
import {
  json,
  recordFetch,
  type RecordedCall,
} from "../support/fetch-recorder";

const env = vi.hoisted(() => ({
  API_BASE: "https://api-m.sandbox.paypal.com",
}));

vi.mock("@/lib/env", () => ({
  getApiBase: async () => env.API_BASE,
  isOffline: async () => false,
  getApprovalReturnUrls: () => ({
    returnUrl: "http://localhost:2999/approve",
    cancelUrl: "http://localhost:2999/approve?cancelled=1",
  }),
}));

import type { LivePlan } from "@/lib/catalog/diff";
import {
  fetchCatalogPlanById,
  fetchPayPalBalances,
  fetchPayPalPlanPricing,
  fetchPayPalPlans,
  fetchPayPalProducts,
  fetchPayPalTransactions,
} from "@/lib/paypal-api";
import { PayPalApiError } from "@/lib/paypal-http";
import { tempDataDir } from "../support/temp-data-dir";

// PayPal Emulator's PayPal client asks state.json whether the sandbox snapshot
// is on (#292) before every request, so it needs a data dir to ask.
tempDataDir("paypal-api-reads");

let calls: RecordedCall[] = [];

function stubFetch(reply: (call: RecordedCall) => Response): void {
  calls = recordFetch(reply, { base: env.API_BASE });
}

/** Answer every request with the same payload. */
function replyWith(
  payload: unknown,
  status = 200,
  headers: HeadersInit = {},
): void {
  stubFetch(() => json(status, payload, headers));
}

/** One raw plan as the billing API returns it, with the fields under test. */
interface RawCycle {
  tenure_type?: string;
  pricing_scheme?: {
    fixed_price?: { value: string; currency_code: string };
    pricing_model?: string;
    tiers?: Array<Record<string, unknown>>;
  };
  frequency?: { interval_unit: string; interval_count: number };
}

interface RawPlanOverrides {
  billing_cycles?: RawCycle[];
  description?: string;
  product_id?: string;
}

function planPayload(overrides: RawPlanOverrides): Record<string, unknown> {
  return {
    id: "P-1",
    name: "Pro",
    status: "ACTIVE",
    create_time: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

/** Fetch one plan through the catalog read, which is `toLivePlan`'s driver. */
async function livePlan(overrides: RawPlanOverrides): Promise<LivePlan> {
  replyWith(planPayload(overrides));
  const plan = await fetchCatalogPlanById("TOKEN-1", "P-1");
  if (!plan) throw new Error("the read answered null for a plan it was given");
  return plan;
}

const REGULAR: RawCycle = {
  tenure_type: "REGULAR",
  pricing_scheme: { fixed_price: { value: "29.00", currency_code: "GBP" } },
  frequency: { interval_unit: "MONTH", interval_count: 1 },
};

/**
 * A tiered REGULAR cycle as sandbox returned it on 2026-10-28, from the
 * create, the single read and the list alike (issue #890): a pricing_scheme
 * with a model and tiers, and no fixed_price.
 */
const TIERED_REGULAR: RawCycle = {
  tenure_type: "REGULAR",
  pricing_scheme: {
    pricing_model: "TIERED",
    tiers: [
      {
        starting_quantity: "1",
        ending_quantity: "10",
        amount: { currency_code: "GBP", value: "5.0" },
      },
      {
        starting_quantity: "11",
        amount: { currency_code: "GBP", value: "4.0" },
      },
    ],
  },
  frequency: { interval_unit: "MONTH", interval_count: 1 },
};

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the plan the catalog diff compares against", () => {
  it("takes price, currency and interval from the REGULAR cycle, not the first one listed", async () => {
    // PayPal lists the trial first. Reading cycle[0] would diff every
    // trialling plan against its trial price and rewrite it every apply.
    const plan = await livePlan({
      billing_cycles: [
        {
          tenure_type: "TRIAL",
          pricing_scheme: {
            fixed_price: { value: "0.00", currency_code: "GBP" },
          },
          frequency: { interval_unit: "DAY", interval_count: 14 },
        },
        {
          tenure_type: "REGULAR",
          pricing_scheme: {
            fixed_price: { value: "29.00", currency_code: "GBP" },
          },
          frequency: { interval_unit: "YEAR", interval_count: 2 },
        },
      ],
    });

    expect(plan.price).toEqual({ amount: 29, currency: "GBP" });
    expect(plan.interval).toBe("YEAR");
    expect(plan.intervalCount).toBe(2);
  });

  it("falls back to the only cycle when none is labelled REGULAR", async () => {
    const plan = await livePlan({
      billing_cycles: [
        {
          pricing_scheme: {
            fixed_price: { value: "5.00", currency_code: "EUR" },
          },
          frequency: { interval_unit: "WEEK", interval_count: 3 },
        },
      ],
    });

    expect(plan.price).toEqual({ amount: 5, currency: "EUR" });
    expect(plan.interval).toBe("WEEK");
  });

  it.each<[string, RawCycle[]]>([
    ["no cycles at all", []],
    ["a tiered REGULAR cycle", [TIERED_REGULAR]],
  ])(
    "boundary, %s: the price is null, never 0 USD (#890)",
    async (_name, billing_cycles) => {
      // Neither states a fixed price. 0 USD would be compared as a price
      // PayPal holds; null makes the diff report a price to set instead.
      const plan = await livePlan({ billing_cycles });

      expect(plan.price).toBeNull();
      expect(plan.interval).toBe("MONTH");
    },
  );

  it.each([
    { boundary: "a 14-day trial is 14 days", unit: "DAY", count: 14, days: 14 },
    { boundary: "a 2-week trial is 14 days", unit: "WEEK", count: 2, days: 14 },
    {
      boundary: "a 1-month trial is 30 days",
      unit: "MONTH",
      count: 1,
      days: 30,
    },
    {
      boundary: "a 1-year trial is 365 days",
      unit: "YEAR",
      count: 1,
      days: 365,
    },
  ])("$boundary", async ({ unit, count, days }) => {
    // The declared trial is written in days, so the multiplier is what
    // decides whether a plan diffs clean or gets rewritten every apply.
    const plan = await livePlan({
      billing_cycles: [
        {
          tenure_type: "TRIAL",
          pricing_scheme: {
            fixed_price: { value: "0.00", currency_code: "GBP" },
          },
          frequency: { interval_unit: unit, interval_count: count },
        },
        REGULAR,
      ],
    });

    expect(plan.trial).toEqual({ days, price: 0 });
  });

  it("reads a trial with no frequency as zero days rather than NaN days", async () => {
    const plan = await livePlan({
      billing_cycles: [{ tenure_type: "TRIAL" }, REGULAR],
    });

    expect(plan.trial).toEqual({ days: 0, price: 0 });
  });

  it("carries a paid trial's own price", async () => {
    const plan = await livePlan({
      billing_cycles: [
        {
          tenure_type: "TRIAL",
          pricing_scheme: {
            fixed_price: { value: "1.00", currency_code: "GBP" },
          },
          frequency: { interval_unit: "DAY", interval_count: 7 },
        },
        REGULAR,
      ],
    });

    expect(plan.trial).toEqual({ days: 7, price: 1 });
  });

  it("leaves trial off entirely when PayPal listed no TRIAL cycle", async () => {
    const plan = await livePlan({ billing_cycles: [REGULAR] });

    // Absent, not `undefined`: the diff walks the keys it was given.
    expect("trial" in plan).toBe(false);
  });

  it.each([
    {
      boundary: "an absent description is unknown, so the key is omitted",
      overrides: { billing_cycles: [REGULAR] },
      present: false,
    },
    {
      // The boundary that separates "unknown" from "cleared". An empty
      // string is a value the developer chose, and dropping it would make
      // apply stop clearing a description it was told to clear.
      boundary: "a description cleared to empty is still a description",
      overrides: { billing_cycles: [REGULAR], description: "" },
      present: true,
    },
  ])("$boundary", async ({ overrides, present }) => {
    const plan = await livePlan(overrides);

    expect("description" in plan).toBe(present);
  });

  it("omits productId when PayPal reported no product", async () => {
    const plan = await livePlan({ billing_cycles: [REGULAR] });

    expect("productId" in plan).toBe(false);
  });
});

describe("the plan the dashboard sync stores", () => {
  /** Sync one listed plan through fetchPayPalPlans, the sync's mapper. */
  async function syncedPlan(billing_cycles: RawCycle[]) {
    replyWith({ plans: [planPayload({ billing_cycles })], total_pages: 1 });
    const plans = await fetchPayPalPlans("TOKEN-1");
    expect(plans).toHaveLength(1);
    return at(plans, 0);
  }

  it("stores the REGULAR cycle's fixed price, amount with currency", async () => {
    const plan = await syncedPlan([REGULAR]);

    expect(plan.price).toEqual({ amount: 29, currency: "GBP" });
  });

  it.each<[string, RawCycle[]]>([
    ["a tiered REGULAR cycle, as sandbox lists one", [TIERED_REGULAR]],
    [
      "a REGULAR cycle with no pricing scheme",
      [
        {
          tenure_type: "REGULAR",
          frequency: { interval_unit: "MONTH", interval_count: 1 },
        },
      ],
    ],
  ])(
    "boundary, %s: the price is null, never 0 USD (#890)",
    async (_name, billing_cycles) => {
      const plan = await syncedPlan(billing_cycles);

      expect(plan.price).toBeNull();
      // The rest of the plan still syncs: only the price is unknown.
      expect(plan).toMatchObject({ id: "P-1", name: "Pro", interval: "MONTH" });
    },
  );
});

describe("reading one plan that may not exist", () => {
  it("answers null for a 404, which is what apply reads as create", async () => {
    replyWith({ name: "RESOURCE_NOT_FOUND" }, 404);

    await expect(fetchCatalogPlanById("TOKEN-1", "P-GONE")).resolves.toBeNull();
  });

  it("raises any other refusal instead of reporting the plan missing", async () => {
    // A 500 read as "missing" mints a SECOND plan against a live catalog.
    replyWith({ name: "INTERNAL_SERVICE_ERROR" }, 500);

    await expect(fetchCatalogPlanById("TOKEN-1", "P-1")).rejects.toBeInstanceOf(
      PayPalApiError,
    );
  });

  it("escapes a plan id that would otherwise break out of the path", async () => {
    replyWith(planPayload({ billing_cycles: [REGULAR] }));

    await fetchCatalogPlanById("TOKEN-1", "P 1/../products");

    expect(at(calls, 0).path).toBe("/v1/billing/plans/P%201%2F..%2Fproducts");
  });
});

describe("a plan's terms, for a subscription priced by a plan PayPal Emulator has not synced", () => {
  it("takes the name and the REGULAR cycle's price, amount with currency", async () => {
    replyWith(
      planPayload({
        billing_cycles: [
          {
            tenure_type: "TRIAL",
            pricing_scheme: {
              fixed_price: { value: "0.00", currency_code: "GBP" },
            },
          },
          REGULAR,
        ],
      }),
    );

    await expect(fetchPayPalPlanPricing("TOKEN-1", "P-1")).resolves.toEqual({
      name: "Pro",
      price: { amount: 29, currency: "GBP" },
    });
    expect(at(calls, 0).path).toBe("/v1/billing/plans/P-1");
  });

  it.each<[string, RawCycle[] | undefined]>([
    ["no billing cycles", undefined],
    ["only a trial cycle", [{ ...REGULAR, tenure_type: "TRIAL" }]],
    [
      "a REGULAR cycle with no fixed price",
      [
        {
          tenure_type: "REGULAR",
          frequency: { interval_unit: "MONTH", interval_count: 1 },
        },
      ],
    ],
    ["a tiered REGULAR cycle", [TIERED_REGULAR]],
  ])(
    "boundary, %s: the price is null, never 0 USD",
    async (_name, billing_cycles) => {
      replyWith(
        planPayload(billing_cycles === undefined ? {} : { billing_cycles }),
      );

      await expect(fetchPayPalPlanPricing("TOKEN-1", "P-1")).resolves.toEqual({
        name: "Pro",
        price: null,
      });
    },
  );

  it("boundary, a 404 answers null: PayPal has no such plan", async () => {
    replyWith({ name: "RESOURCE_NOT_FOUND" }, 404);

    await expect(
      fetchPayPalPlanPricing("TOKEN-1", "P-GONE"),
    ).resolves.toBeNull();
  });

  it("boundary, any other refusal is raised, not read as a missing plan", async () => {
    replyWith({ name: "INTERNAL_SERVICE_ERROR" }, 500);

    await expect(
      fetchPayPalPlanPricing("TOKEN-1", "P-1"),
    ).rejects.toBeInstanceOf(PayPalApiError);
  });
});

describe("a paginated list", () => {
  /** Answer every page with `total_pages`, and one product per page. */
  function pagesOf(totalPages: number): void {
    stubFetch((call) => {
      const page = new URL(call.url).searchParams.get("page") ?? "1";
      return json(200, {
        products: [{ id: `PROD-${page}`, name: `Product ${page}` }],
        total_pages: totalPages,
      });
    });
  }

  it("asks for exactly one page when PayPal reports one", async () => {
    pagesOf(1);

    const products = await fetchPayPalProducts("TOKEN-1");

    expect(calls).toHaveLength(1);
    expect(products).toEqual([{ id: "PROD-1", name: "Product 1" }]);
  });

  it("stops at the tenth page and says so, rather than truncating quietly", async () => {
    // A resource on page 11 read as missing is a duplicate waiting to be
    // created, so the cap has to be audible in the log.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    pagesOf(12);

    const products = await fetchPayPalProducts("TOKEN-1");

    expect(calls).toHaveLength(10);
    expect(products).toHaveLength(10);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("12 pages available but only 10 fetched"),
    );
  });

  it("names a product PayPal listed without one as empty rather than undefined", async () => {
    replyWith({ products: [{ id: "PROD-1" }] });

    await expect(fetchPayPalProducts("TOKEN-1")).resolves.toEqual([
      { id: "PROD-1", name: "" },
    ]);
  });

  it("reads a page with no products as an empty list", async () => {
    replyWith({});

    await expect(fetchPayPalProducts("TOKEN-1")).resolves.toEqual([]);
  });
});

describe("the balances the Overview card shows", () => {
  const BALANCE = {
    currency: "GBP",
    primary: true,
    total_balance: { value: "120.00", currency_code: "GBP" },
    available_balance: { value: "100.00", currency_code: "GBP" },
    withheld_balance: { value: "20.00", currency_code: "GBP" },
  };

  it.each([
    {
      boundary: "a currency filter is sent as currency_code",
      opts: { currency: "GBP" },
      path: "/v1/reporting/balances?currency_code=GBP",
    },
    {
      boundary: "no filter sends no query string at all",
      opts: {},
      path: "/v1/reporting/balances",
    },
  ])("$boundary", async ({ opts, path }) => {
    replyWith({ balances: [BALANCE] });

    await fetchPayPalBalances("TOKEN-1", opts);

    expect(at(calls, 0).path).toBe(path);
  });

  it("keeps an omitted available or withheld balance unknown, not zero", async () => {
    // `0` is a fact about the account. `null` is "PayPal did not say", and
    // the card prints them differently on purpose.
    replyWith({
      balances: [
        {
          currency: "USD",
          primary: false,
          total_balance: { value: "10.00", currency_code: "USD" },
        },
      ],
    });

    const { balances } = await fetchPayPalBalances("TOKEN-1");

    expect(at(balances, 0)).toEqual({
      currency: "USD",
      primary: false,
      total: "10.00",
      available: null,
      withheld: null,
    });
  });

  it("marks primary only where PayPal flagged it, not where a value is merely truthy", async () => {
    replyWith({
      balances: [
        { ...BALANCE, currency: "GBP", primary: true },
        // Truthy, and not the flag: `Boolean(entry.primary)` would report a
        // second primary balance for an account that has one.
        { ...BALANCE, currency: "EUR", primary: 1 },
      ],
    });

    const { balances } = await fetchPayPalBalances("TOKEN-1");

    expect(balances.map((b) => b.primary)).toEqual([true, false]);
  });

  it("reads an answer with no balances and no timestamps as empty and unknown", async () => {
    replyWith({});

    await expect(fetchPayPalBalances("TOKEN-1")).resolves.toEqual({
      balances: [],
      asOfTime: null,
      lastRefreshTime: null,
    });
  });

  it("leaves any other refusal as the PayPalApiError the caller classifies", async () => {
    replyWith({ name: "INTERNAL_SERVICE_ERROR" }, 500);

    await expect(fetchPayPalBalances("TOKEN-1")).rejects.toBeInstanceOf(
      PayPalApiError,
    );
  });
});

describe("a 403 from Transaction Search, in the reader's words (#826)", () => {
  let reported: MockInstance<typeof console.error>;

  beforeEach(() => {
    reported = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    reported.mockRestore();
  });

  // Both reads sit behind the one app feature, and each turns PayPal's 403
  // into the instruction that fixes it. PayPal's own answer is the
  // developer's evidence that the guess is right, so it is kept, in the
  // terminal, under the reference the sentence names: never in the copy.
  // "TOKEN-1" was minted by no exchange in this process, so the copy names
  // both waits: PayPal's token cache and its publishing delay (#1024). The
  // two cases a minted token decides are pinned in
  // reporting-scope-refusal.test.ts.
  it.each([
    {
      read: "balances",
      fetch: () => fetchPayPalBalances("TOKEN-1"),
      opens:
        "PayPal refused the balances read for this app (403), so PayPal Emulator could not read its balances.",
      logs: "PayPal refused the balances read for this app (403)",
    },
    {
      read: "transactions",
      fetch: () => fetchPayPalTransactions("TOKEN-1", 7),
      opens:
        "PayPal refused Transaction Search for this app (403), so PayPal Emulator could not read its transactions.",
      logs: "PayPal refused Transaction Search for this app (403)",
    },
  ])(
    "$read: the copy keeps the instruction and the log keeps PayPal's answer",
    async ({ fetch, opens, logs }) => {
      replyWith({ name: "NOT_AUTHORIZED" }, 403, {
        "paypal-debug-id": "d3bu9id403",
      });

      const failure = await fetch().catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(Error);
      const { message } = failure as Error;
      // Sliced rather than startsWith, so drifted copy prints both sentences.
      expect(message.slice(0, opens.length)).toBe(opens);
      expect(message).toContain("developer.paypal.com → Apps & Credentials");
      expect(message).toContain("up to nine hours");
      expect(message).toContain("up to three hours");
      expect(message).not.toContain("a few minutes");
      for (const internal of ["{", "NOT_AUTHORIZED", "d3bu9id403"]) {
        expect(message).not.toContain(internal);
      }
      const reference = /under reference ([0-9a-f]{8})\.$/.exec(message)?.[1];
      expect(reference).toBeDefined();
      expect(reported).toHaveBeenCalledTimes(1);
      const logged = String(at(reported.mock.calls, 0)[0]);
      expect(logged).toContain(
        `[paypal-emulator] reference ${reference ?? ""}: ${logs}.`,
      );
      expect(logged).toContain('{"name":"NOT_AUTHORIZED"}');
      expect(logged).toContain("d3bu9id403");
    },
  );
});
