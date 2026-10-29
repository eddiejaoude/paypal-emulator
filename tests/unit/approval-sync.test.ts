/**
 * The read a real buyer-approval return triggers (#183): lib/approval-sync.ts
 * maps an Orders v2 order and a Subscriptions v1 subscription into the rows
 * PayPal Emulator stores.
 *
 * All of it is fallback chains, and only two canned happy paths ever ran
 * (approval-real-return.spec.ts, sandbox only). The fallbacks are what matter,
 * because PayPal genuinely omits these fields: an order created but not
 * approved has no payer name, a subscription in its first cycle has no
 * `last_payment`, and neither resource carries the plan's name or price — the
 * synced plan does, when there is one.
 *
 * Two seams: the PayPal client (no account here) and the store (the mapping is
 * the claim, not the SQL). Both are replaced, so what the store is ASKED to
 * write is the assertion.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PayPalOrderDetail,
  PayPalSubscriptionDetail,
} from "@/lib/paypal-api";
import type { BillingPlan, Order, PaymentStatus, Subscriber } from "@/types";
import {
  syncApprovedOrder,
  syncApprovedSubscription,
} from "@/lib/approval-sync";
import { NEXT_BILLING_UNSET } from "@/lib/subscription-status";
import { tempDataDir } from "../support/temp-data-dir";
import { at } from "../support/at";

tempDataDir("approval-sync", { environment: "sandbox", credentials: true });

const h = vi.hoisted(() => ({
  order: null as unknown,
  subscription: null as unknown,
  plans: [] as unknown[],
  plansFail: { value: false },
  inserted: [] as unknown[],
  upserted: [] as unknown[],
  plansCalls: { n: 0 },
  /** PayPal's answer for a plan PayPal Emulator has not synced; null is a 404. */
  livePlan: null as unknown,
  planAsks: [] as string[],
  /** PayPal does not answer the plan read: a timeout, a 5xx, a 401. */
  livePlanFails: { value: false },
}));

vi.mock("@/lib/paypal-api", () => ({
  getPayPalToken: async () => "unit-test-token",
  fetchPayPalOrderById: async () => h.order,
  fetchPayPalSubscriptionById: async () => h.subscription,
  fetchPayPalPlanPricing: async (_token: string, planId: string) => {
    h.planAsks.push(planId);
    if (h.livePlanFails.value) throw new Error("PayPal did not answer");
    return h.livePlan;
  },
}));

vi.mock("@/lib/sync-store", () => ({
  insertPayment: async (row: unknown) => void h.inserted.push(row),
  upsertSubscriber: async (row: unknown) => void h.upserted.push(row),
  getSyncedPlans: async () => {
    h.plansCalls.n++;
    // What a machine with no synced plan data really does: the read fails,
    // and the approval must still land.
    if (h.plansFail.value) throw new Error("no such table: plans");
    return h.plans;
  },
}));

/** A plan as the sync store holds it — the only source of a recurring price. */
function syncedPlan(overrides: Partial<BillingPlan> = {}): BillingPlan {
  return {
    id: "P-PLAN-1",
    name: "Pro Monthly",
    description: "Pro, billed monthly",
    price: { amount: 20, currency: "EUR" },
    interval: "MONTH",
    intervalCount: 1,
    subscribers: 0,
    status: "ACTIVE",
    createdAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

beforeEach(() => {
  h.order = null;
  h.subscription = null;
  h.plans = [];
  h.plansFail.value = false;
  h.inserted = [];
  h.upserted = [];
  h.plansCalls.n = 0;
  h.livePlan = null;
  h.planAsks = [];
  h.livePlanFails.value = false;
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Run the order sync against `detail` and return the row it stored.
 *
 * A detail that names no `purchase_units` gets one, because an order with no
 * amount is now REFUSED rather than stored as zero of an invented currency,
 * and the cases below that say nothing about money are about status, intent,
 * the payer and the date. The two cases that are about the amount pass their
 * own `purchase_units` and are asserted against `syncApprovedOrder` directly.
 */
async function syncOrder(detail: PayPalOrderDetail): Promise<Order> {
  h.order = detail.purchase_units
    ? detail
    : {
        ...detail,
        purchase_units: [{ amount: { value: "42.50", currency_code: "GBP" } }],
      };
  const result = await syncApprovedOrder(detail.id);
  if (result.kind !== "stored") {
    throw new Error(
      `Expected a stored order, but the sync said ${result.kind}`,
    );
  }
  // The row returned to the page and the row written to the store are the
  // same object — the page must never show something that was not stored.
  expect(at(h.inserted, 0)).toBe(result.order);
  return result.order;
}

/** Run the subscription sync against `detail` and return the row it stored. */
async function syncSubscription(
  detail: PayPalSubscriptionDetail,
): Promise<Subscriber> {
  h.subscription = detail;
  const row = await syncApprovedSubscription(detail.id);
  expect(row).not.toBeNull();
  expect(at(h.upserted, 0)).toBe(row);
  return row as Subscriber;
}

describe("syncApprovedOrder", () => {
  it("maps a fully populated order", async () => {
    const row = await syncOrder({
      id: "O-APPROVED-FULL",
      status: "COMPLETED",
      intent: "CAPTURE",
      purchase_units: [{ amount: { value: "42.50", currency_code: "GBP" } }],
      payer: {
        email_address: "buyer@example.com",
        name: { given_name: "Ada", surname: "Lovelace" },
      },
      create_time: "2026-02-01T09:00:00Z",
    });

    expect(row).toEqual({
      kind: "order",
      id: "O-APPROVED-FULL",
      status: "COMPLETED",
      amount: 42.5,
      currency: "GBP",
      customer: "buyer@example.com",
      customerName: "Ada Lovelace",
      createdAt: "2026-02-01T09:00:00Z",
      intent: "CAPTURE",
    });
  });

  it.each<[string, PaymentStatus]>([
    // The three wire statuses that are already PaymentStatus values.
    ["APPROVED", "APPROVED"],
    ["COMPLETED", "COMPLETED"],
    ["VOIDED", "VOIDED"],
    // CREATED is a created-but-unapproved order, which PayPal Emulator's payments model
    // calls PENDING. So is anything else PayPal might add.
    ["CREATED", "PENDING"],
    ["SAVED", "PENDING"],
    ["PAYER_ACTION_REQUIRED", "PENDING"],
    ["completed", "PENDING"],
    ["", "PENDING"],
  ])("stores wire status %s as %s", async (wire, expected) => {
    const row = await syncOrder({ id: "O-1", status: wire });
    expect(row.status).toBe(expected);
  });

  it("keeps AUTHORIZE intent and treats anything else as a capture", async () => {
    expect(
      (await syncOrder({ id: "O-1", status: "APPROVED", intent: "AUTHORIZE" }))
        .intent,
    ).toBe("AUTHORIZE");
    h.inserted = [];
    expect(
      (await syncOrder({ id: "O-2", status: "APPROVED", intent: "CAPTURE" }))
        .intent,
    ).toBe("CAPTURE");
    h.inserted = [];
    // No intent reported: assume the common case rather than inventing a
    // status the dashboard would offer an Authorize button for.
    expect((await syncOrder({ id: "O-3", status: "APPROVED" })).intent).toBe(
      "CAPTURE",
    );
  });

  it("reports an order PayPal named no amount for as amount-less", async () => {
    // It used to store zero of an invented USD. PayPal's minimal create
    // answer carries no money at all, so that fabricated a currency for
    // every such order, and money never travels without its real currency.
    // The honest answer is no row: the capture that follows carries the
    // amount, and the row appears then.
    //
    // Not the same outcome as a missing order, and the difference is the
    // point: the /approve card names this one, and telling a developer the
    // order was not found at PayPal when PayPal has just described it sends
    // them after a bug that is not there.
    h.order = { id: "O-1", status: "CREATED" };
    await expect(syncApprovedOrder("O-1")).resolves.toEqual({
      kind: "no-amount",
    });
    expect(h.inserted).toEqual([]);
  });

  it("refuses an amount it cannot parse rather than storing zero", async () => {
    // A NaN amount would render as an empty cell and poison every total, and
    // rounding it to zero would report a payment that did not happen. The
    // order is still one PayPal answered for, so it reads as amount-less.
    h.order = {
      id: "O-1",
      status: "CREATED",
      purchase_units: [
        { amount: { value: "not money", currency_code: "GBP" } },
      ],
    };
    await expect(syncApprovedOrder("O-1")).resolves.toEqual({
      kind: "no-amount",
    });
    expect(h.inserted).toEqual([]);
  });

  it("reads the amount from the first purchase unit only", async () => {
    const row = await syncOrder({
      id: "O-1",
      status: "COMPLETED",
      purchase_units: [
        { amount: { value: "10.00", currency_code: "USD" } },
        { amount: { value: "99.00", currency_code: "EUR" } },
      ],
    });
    expect(row.amount).toBe(10);
    expect(row.currency).toBe("USD");
  });

  it("leaves the customer key empty when PayPal reports no payer email", async () => {
    // `customer` is the join key for the Customers page, so it must be the
    // email or nothing — never a display name.
    const row = await syncOrder({
      id: "O-1",
      status: "APPROVED",
      payer: { name: { given_name: "Ada" } },
    });
    expect(row.customer).toBe("");
    expect(row.customerName).toBe("Ada");
  });

  it.each<
    [
      string,
      { given_name?: string; surname?: string } | undefined,
      string | undefined,
    ]
  >([
    ["both names", { given_name: "Ada", surname: "Lovelace" }, "Ada Lovelace"],
    ["a given name only", { given_name: "Ada" }, "Ada"],
    ["a surname only", { surname: "Lovelace" }, "Lovelace"],
    // Absent, not "": a display-only field that is present but empty would
    // render as a blank name where the email should show through.
    ["an empty name object", {}, undefined],
    ["empty strings", { given_name: "", surname: "" }, undefined],
    ["no name object", undefined, undefined],
  ])("derives the display name from %s", async (_label, name, expected) => {
    const row = await syncOrder({
      id: "O-1",
      status: "APPROVED",
      payer: { email_address: "buyer@example.com", ...(name ? { name } : {}) },
    });
    expect(row.customerName).toBe(expected);
  });

  it("dates an order PayPal gave no create_time to now", async () => {
    vi.useFakeTimers({ now: new Date("2026-03-01T12:00:00.000Z") });
    try {
      const row = await syncOrder({ id: "O-1", status: "CREATED" });
      expect(row.createdAt).toBe("2026-03-01T12:00:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports an order PayPal does not have as not found", async () => {
    h.order = null;
    await expect(syncApprovedOrder("O-missing")).resolves.toEqual({
      kind: "not-found",
    });
    expect(h.inserted).toEqual([]);
  });
});

describe("syncApprovedSubscription", () => {
  it("maps a fully populated subscription", async () => {
    const row = await syncSubscription({
      id: "I-APPROVED-FULL",
      status: "ACTIVE",
      plan_id: "P-PLAN-1",
      plan: { name: "Pro Monthly (from PayPal)" },
      subscriber: { email_address: "buyer@example.com" },
      billing_info: {
        next_billing_time: "2026-04-01T00:00:00Z",
        last_payment: { amount: { value: "20.00", currency_code: "GBP" } },
      },
      create_time: "2026-03-01T00:00:00Z",
    });

    expect(row).toEqual({
      id: "I-APPROVED-FULL",
      planId: "P-PLAN-1",
      planName: "Pro Monthly (from PayPal)",
      email: "buyer@example.com",
      status: "ACTIVE",
      nextBillingDate: "2026-04-01T00:00:00Z",
      price: { amount: 20, currency: "GBP" },
      createdAt: "2026-03-01T00:00:00Z",
    });
  });

  it("falls back to the synced plan for the name and the recurring price", async () => {
    // A subscription in its first cycle has no last_payment, and the
    // subscription resource never carries the plan's price.
    h.plans = [syncedPlan()];
    const row = await syncSubscription({
      id: "I-1",
      status: "APPROVAL_PENDING",
      plan_id: "P-PLAN-1",
    });

    expect(row.planName).toBe("Pro Monthly");
    expect(row.price).toEqual({ amount: 20, currency: "EUR" });
    // Synced, so PayPal was not asked.
    expect(h.planAsks).toEqual([]);
  });

  it("boundary: a synced plan with no fixed price leaves the price unknown, never 0 USD (#890)", async () => {
    // A tiered plan, as plan sync now stores it. The synced copy answers
    // the way PayPal's own read does, so the row's price is unknown.
    h.plans = [syncedPlan({ name: "Tiered", price: null })];
    const row = await syncSubscription({
      id: "I-1",
      status: "APPROVAL_PENDING",
      plan_id: "P-PLAN-1",
    });

    expect(row.planName).toBe("Tiered");
    expect(row.price).toBeNull();
    expect(h.planAsks).toEqual([]);
  });

  it("asks PayPal for a plan PayPal Emulator has not synced", async () => {
    // The same lookup the webhook path makes (lib/subscription-mapping.ts).
    h.livePlan = {
      name: "Live Plan",
      price: { amount: 12.5, currency: "GBP" },
    };
    const row = await syncSubscription({
      id: "I-1",
      status: "APPROVAL_PENDING",
      plan_id: "P-PLAN-1",
    });

    expect(h.planAsks).toEqual(["P-PLAN-1"]);
    expect(row.planName).toBe("Live Plan");
    expect(row.price).toEqual({ amount: 12.5, currency: "GBP" });
  });

  it("prefers the last payment over the plan's price", async () => {
    // What the buyer was actually charged beats what the plan says — a
    // mid-cycle price change would otherwise rewrite history.
    h.plans = [syncedPlan({ price: { amount: 20, currency: "EUR" } })];
    const row = await syncSubscription({
      id: "I-1",
      status: "ACTIVE",
      plan_id: "P-PLAN-1",
      billing_info: {
        last_payment: { amount: { value: "15.00", currency_code: "USD" } },
      },
    });

    expect(row.price).toEqual({ amount: 15, currency: "USD" });
  });

  it("prefers PayPal's own plan name over the synced one", async () => {
    h.plans = [syncedPlan({ name: "Stale Local Name" })];
    const row = await syncSubscription({
      id: "I-1",
      status: "ACTIVE",
      plan_id: "P-PLAN-1",
      plan: { name: "Pro Monthly" },
    });
    expect(row.planName).toBe("Pro Monthly");
  });

  it("names the plan by its id when nothing else knows the name", async () => {
    h.plans = [syncedPlan({ id: "P-OTHER" })];
    const row = await syncSubscription({
      id: "I-1",
      status: "ACTIVE",
      plan_id: "P-PLAN-1",
    });

    // The synced plan is a different plan and PayPal has no such plan, so
    // nothing states a name or a price: the price is stored as unknown,
    // never as 0 USD (issue #881).
    expect(h.planAsks).toEqual(["P-PLAN-1"]);
    expect(row.planName).toBe("P-PLAN-1");
    expect(row.price).toBeNull();
  });

  it("boundary, PayPal's plan states no fixed price: stored, price unknown (#881)", async () => {
    // A tiered or volume plan has no REGULAR fixed price to read.
    h.livePlan = { name: "Tiered Plan", price: null };
    const row = await syncSubscription({
      id: "I-1",
      status: "ACTIVE",
      plan_id: "P-PLAN-1",
    });

    expect(h.planAsks).toEqual(["P-PLAN-1"]);
    expect(row.planName).toBe("Tiered Plan");
    expect(row.price).toBeNull();
    expect(h.upserted).toEqual([row]);
  });

  it("stores the subscription even when the plan read fails", async () => {
    // `.catch(() => [])`: an unreadable plans table must not lose the
    // approval the buyer just completed.
    h.plansFail.value = true;
    const row = await syncSubscription({
      id: "I-1",
      status: "ACTIVE",
      plan_id: "P-PLAN-1",
    });

    expect(h.plansCalls.n).toBe(1);
    expect(row.planName).toBe("P-PLAN-1");
    expect(row.price).toBeNull();
    expect(h.upserted).toEqual([row]);
  });

  it("stores the subscription even when PayPal does not answer for its plan", async () => {
    // The subscription read succeeded, so the approval is real: a failed plan
    // read is no plan, said once in the log, and the row still lands.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    h.livePlanFails.value = true;
    const row = await syncSubscription({
      id: "I-1",
      status: "ACTIVE",
      plan_id: "P-PLAN-1",
    });

    expect(h.planAsks).toEqual(["P-PLAN-1"]);
    expect(row.planName).toBe("P-PLAN-1");
    expect(row.price).toBeNull();
    expect(h.upserted).toEqual([row]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does not read the plans table when the subscription names no plan", async () => {
    h.plans = [syncedPlan()];
    const row = await syncSubscription({ id: "I-1", status: "ACTIVE" });

    expect(h.plansCalls.n).toBe(0);
    expect(h.planAsks).toEqual([]);
    expect(row.planId).toBe("");
    expect(row.planName).toBe("");
    expect(row.price).toBeNull();
  });

  it("stores an unreadable status as UNKNOWN and says so once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const row = await syncSubscription({
      id: "I-1",
      status: "SOMETHING_PAYPAL_ADDED",
      plan_id: "P-PLAN-1",
    });

    expect(row.status).toBe("UNKNOWN");
    expect(warn).toHaveBeenCalledOnce();
  });

  it("stores the next billing date as unset when PayPal reports none", async () => {
    // The row carries no word at all: which word an absent date deserves
    // depends on the subscription's CURRENT status, and a status can move
    // without this column moving (updateSubscriberStatus in lib/sync-store),
    // so nextBillingLabel picks it at render instead. #337.
    const row = await syncSubscription({
      id: "I-1",
      status: "APPROVAL_PENDING",
    });
    expect(row.nextBillingDate).toBe(NEXT_BILLING_UNSET);
    expect(row.email).toBe("");
  });

  it("treats a last payment with no value as no payment: the synced plan prices it", async () => {
    // A currency with no amount is not a payment of zero. It used to store
    // 0 CAD; the plan is the only source that states a price (issue #840).
    h.plans = [syncedPlan({ price: { amount: 20, currency: "EUR" } })];
    const row = await syncSubscription({
      id: "I-1",
      status: "ACTIVE",
      plan_id: "P-PLAN-1",
      billing_info: { last_payment: { amount: { currency_code: "CAD" } } },
    });
    expect(row.price).toEqual({ amount: 20, currency: "EUR" });
  });

  it("dates a subscription PayPal gave no create_time to now", async () => {
    vi.useFakeTimers({ now: new Date("2026-03-01T12:00:00.000Z") });
    try {
      const row = await syncSubscription({ id: "I-1", status: "ACTIVE" });
      expect(row.createdAt).toBe("2026-03-01T12:00:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stores nothing when PayPal has no such subscription", async () => {
    h.subscription = null;
    await expect(syncApprovedSubscription("I-missing")).resolves.toBeNull();
    expect(h.upserted).toEqual([]);
  });
});
