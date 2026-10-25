import { describe, expect, it, vi } from "vitest";
import type * as MockModule from "@/lib/mock";
import { tempDataDir } from "../support/temp-data-dir";
import { resourceRefKey } from "@/lib/request-correlation";
import {
  SAMPLE_PLAN_NAMES,
  SAMPLE_PLANS,
  SAMPLE_TRANSACTIONS,
} from "@/lib/sample-ids";

/**
 * Three rules in `lib/paypal.ts` that only ever run over the sample set, and
 * that the shipped sample set cannot express (#364):
 *
 *   • a PayPal `transaction_id` resolves a payment only when it names exactly
 *     one row. PayPal's Transaction Search can list two rows under one id
 *     ("A transaction ID is not unique in the reporting system"), and no two
 *     shipped samples share one, so a first-match resolver passed the suite.
 *   • a buyer PayPal Emulator knows only from a subscription is still a customer. Every
 *     shipped subscriber also has a payment, so the subscription half of the
 *     `getCustomer` guard never decided anything.
 *   • a refund larger than its capture keeps nothing, never negative money
 *     (#319). No shipped sample carries a `refundedAmount`.
 *
 * #364 chose to hold them here rather than ship the rows: the samples are
 * also what the emulator seed writes, so new rows would move every offline
 * surface and its visual baselines. The real module is spread and four
 * payment rows plus one subscriber appended, one set per state above, so
 * what runs is the actual pre-sync branch over the actual samples plus
 * exactly the states it needs. Nothing is stored: the
 * absent sync marker in a fresh data dir is what selects that branch, and
 * the store's half of each rule is held in paypal-read-model.test.ts.
 */

const fixture = vi.hoisted(() => ({
  // Shaped like a real one (17 alphanumeric characters), so the derived row
  // keys are what a sync would derive for it.
  sharedTransactionId: "9FX36410AB7720315",
  sharedBuyer: "shared.txn.buyer@example.com",
  subscriberOnly: "trial.only@example.com",
  overRefundedBuyer: "over.refunded@example.com",
}));

vi.mock("@/lib/mock", async (importOriginal) => {
  const actual = await importOriginal<typeof MockModule>();
  // Imported inside the factory because vi.mock is hoisted above this
  // file's static imports, so their bindings do not exist yet when it runs.
  const { withRowKey } = await import("@/lib/payment-key");
  const ids = await import("@/lib/sample-ids");
  const shared = {
    kind: "transaction",
    transactionId: fixture.sharedTransactionId,
    status: "COMPLETED",
    currency: "USD",
    customer: fixture.sharedBuyer,
    createdAt: "2026-05-02T10:00:00Z",
  } as const;
  return {
    ...actual,
    mockPayments: [
      ...actual.mockPayments,
      // Two reporting rows under one transaction_id. The event codes differ
      // because that is what makes them two rows (lib/payment-key.ts derives
      // the key from it); which is balance affecting does not matter here.
      {
        ...withRowKey({ ...shared, eventCode: "T0006", amount: 40 }),
        source: "emulator",
      },
      {
        ...withRowKey({ ...shared, eventCode: "T0007", amount: 2 }),
        source: "emulator",
      },
      // A completed 50 beside a partial refund recorded as larger than its
      // own 30: what the buyer kept is 50, not 50 + (30 - 45) = 35.
      {
        kind: "order",
        id: "FIXTURE-ORDER-KEPT",
        intent: "CAPTURE",
        status: "COMPLETED",
        amount: 50,
        currency: "USD",
        customer: fixture.overRefundedBuyer,
        createdAt: "2026-05-03T10:00:00Z",
        source: "emulator",
      },
      {
        kind: "order",
        id: "FIXTURE-ORDER-OVER-REFUNDED",
        intent: "CAPTURE",
        status: "PARTIALLY_REFUNDED",
        amount: 30,
        refundedAmount: 45,
        currency: "USD",
        customer: fixture.overRefundedBuyer,
        createdAt: "2026-05-04T10:00:00Z",
        source: "emulator",
      },
    ],
    mockSubscribers: [
      ...actual.mockSubscribers,
      // Still in a free trial, so PayPal has billed nothing yet: a real
      // subscriber with no payment to their name.
      {
        id: "I-FIXTURE0TRIAL",
        planId: ids.SAMPLE_PLANS.proMonthlyTrial,
        planName: ids.SAMPLE_PLAN_NAMES.proMonthlyTrial,
        email: fixture.subscriberOnly,
        status: "ACTIVE",
        nextBillingDate: "2026-05-19T00:00:00Z",
        price: { amount: 29, currency: "USD" },
        createdAt: "2026-05-05T09:00:00Z",
        trialEndsAt: "2026-05-19T00:00:00Z",
      },
    ],
  } satisfies typeof actual;
});

tempDataDir("paypal-presync-rules", {
  environment: "offline",
  credentials: false,
});

const {
  countPaymentsForTransactionId,
  getCustomer,
  getPayment,
  getPaymentWithTimeline,
  listCustomersPage,
  resolveTimelineRowKeys,
} = await import("@/lib/paypal");
const { mockPayments } = await import("@/lib/mock");

/** The fixture's two row keys, as the pre-sync branch sees them. */
const sharedRowKeys = mockPayments
  .filter(
    (p) =>
      p.kind === "transaction" &&
      p.transactionId === fixture.sharedTransactionId,
  )
  .map((p) => p.id);

describe("a transaction_id that covers two rows, before a sync", () => {
  it("resolves to no payment rather than the first row", async () => {
    // A first match would put 40 USD on a page whose URL names the whole
    // transaction, which reported 42 across two rows.
    expect(await getPayment(fixture.sharedTransactionId)).toBeNull();
    expect(
      await getPaymentWithTimeline(fixture.sharedTransactionId),
    ).toBeNull();
  });

  it("counts both rows, so the page can offer the choice", async () => {
    expect(
      await countPaymentsForTransactionId(fixture.sharedTransactionId),
    ).toBe(2);
  });

  it("still opens each row by its own key", async () => {
    // Also the premise for this block: two rows that collapsed to one key
    // would read [40, 40] here, while the count and the resolver above
    // filter on transactionId and would not notice.
    expect(new Set(sharedRowKeys).size).toBe(2);
    const amounts = await Promise.all(
      sharedRowKeys.map(async (key) => (await getPayment(key))?.amount),
    );

    expect(amounts.sort((a = 0, b = 0) => a - b)).toEqual([2, 40]);
  });

  it("offers no timeline link for it, where a single-row id gets one", async () => {
    const shared = {
      kind: "transaction",
      id: fixture.sharedTransactionId,
    } as const;
    const single = {
      kind: "transaction",
      id: SAMPLE_TRANSACTIONS.completed,
    } as const;

    const resolved = await resolveTimelineRowKeys([shared, single]);

    expect(resolved).not.toHaveProperty(
      resourceRefKey("transaction", shared.id),
    );
    // The other half of the boundary: the rule is "exactly one", not "never".
    expect(resolved[resourceRefKey("transaction", single.id)]).toBeDefined();
  });
});

describe("a buyer known only from a subscription, before a sync", () => {
  it("has a profile carrying the subscription and no payments", async () => {
    const customer = await getCustomer(fixture.subscriberOnly);

    expect(customer).not.toBeNull();
    expect(customer?.payments).toEqual([]);
    expect(customer?.subscriptions.map((s) => s.planId)).toEqual([
      SAMPLE_PLANS.proMonthlyTrial,
    ]);
    expect(customer?.spend).toEqual([]);
    // Nothing else dates them, so the subscription is when they were first
    // seen.
    expect(customer?.firstSeen).toBe("2026-05-05T09:00:00Z");
    expect(customer?.totals).toEqual({
      payments: 0,
      completedPayments: 0,
      subscriptions: 1,
      activeSubscriptions: 1,
    });
  });

  it("is listed on the customers page the profile link comes from", async () => {
    // A row on the list whose profile 404s is the failure the guard's
    // subscription half prevents, so both ends are asserted together.
    const { customers } = await listCustomersPage(1, 100);
    const listed = customers.find((c) => c.email === fixture.subscriberOnly);

    expect(listed?.paymentCount).toBe(0);
    expect(listed?.activePlanNames).toEqual([
      SAMPLE_PLAN_NAMES.proMonthlyTrial,
    ]);
  });

  it("does not widen the guard to an email the fixture almost names", async () => {
    // The subscriber's own address on another domain, and a prefix of it:
    // a guard matching on the local part, or by substring, would hand
    // either one the trial subscriber's profile.
    const [local] = fixture.subscriberOnly.split("@");

    expect(await getCustomer(`${local}@example.net`)).toBeNull();
    expect(await getCustomer(fixture.subscriberOnly.slice(0, -4))).toBeNull();
  });
});

describe("a refund recorded as larger than its capture, before a sync", () => {
  it("keeps nothing from that payment and takes nothing from the other", async () => {
    const customer = await getCustomer(fixture.overRefundedBuyer);

    expect(customer?.spend).toEqual([
      { currency: "USD", total: 50, completed: 1 },
    ]);
    // Out of the money, never out of the history.
    expect(customer?.totals.payments).toBe(2);
  });
});
