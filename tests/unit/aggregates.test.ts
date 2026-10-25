/**
 * Currency-safety regression tests for the SQL aggregates, run against a real
 * throwaway SQLite database (PAYPAL_EMULATOR_DATA_DIR set before the store loads).
 *
 * The bugs these guard against:
 *   - revenue summed across different currencies into one number
 *   - the total labeled with whatever currency the newest row happened to be
 *   - any COMPLETED reporting row counted as revenue regardless of sign
 */
import { beforeAll, describe, expect, it } from "vitest";
import { SAMPLE_SUBSCRIBERS, SAMPLE_TRANSACTIONS } from "@/lib/sample-ids";
import { tempDataDir } from "../support/temp-data-dir";
import type { Order, PaymentTransaction } from "@/types";

tempDataDir("unit");
const storePromise = import("@/lib/sync-store");

/**
 * A Transaction Search reporting row — deliberately has no `intent`.
 *
 * These fixtures set `id` (PayPal Emulator's row key) by hand so the assertions can
 * name rows readably; a real sync derives it with withRowKey(). PayPal's
 * transaction_id defaults to the same value, which is what the pre-row-key
 * data looked like.
 */
function tx(
  partial: Partial<PaymentTransaction> &
    Pick<PaymentTransaction, "id" | "amount">,
): PaymentTransaction {
  return {
    kind: "transaction",
    status: "COMPLETED",
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-08-01T00:00:00Z",
    transactionId: partial.id,
    ...partial,
  };
}

/** An Orders v2 order — the only kind that carries an intent. */
function order(partial: Partial<Order> & Pick<Order, "id" | "amount">): Order {
  return {
    kind: "order",
    status: "PENDING",
    currency: "USD",
    customer: "orderer@example.com",
    createdAt: "2026-08-02T00:00:00Z",
    intent: "AUTHORIZE",
    ...partial,
  };
}

beforeAll(async () => {
  const store = await storePromise;
  await store.replacePayments(
    [
      tx({ id: "USD-1", amount: 100, fee: -3 }),
      tx({ id: "USD-2", amount: 50, fee: -1.5 }),
      tx({ id: "USD-REFUNDED", amount: 25, fee: -1, status: "REFUNDED" }),
      // The reversal's own reporting row: negative, must not double-count
      tx({ id: "USD-REVERSAL", amount: -25, fee: 1 }),
      tx({ id: "USD-DENIED", amount: 10, status: "DECLINED" }),
      tx({ id: "USD-PENDING", amount: 5, status: "PENDING" }),
      // Partial refund: $60 captured, $20 refunded so far
      tx({
        id: "USD-PARTIAL",
        amount: 60,
        status: "PARTIALLY_REFUNDED",
        refundedAmount: 20,
      }),
      // eCheck still settling: money NOT arrived — excluded from every figure
      tx({ id: "USD-SETTLING", amount: 15, status: "PENDING_SETTLEMENT" }),
      // A second currency — newest row, exposing the old "label the total with
      // the latest row's currency" bug
      tx({
        id: "EUR-1",
        amount: 40,
        currency: "EUR",
        createdAt: "2026-08-20T00:00:00Z",
      }),
      // An Orders v2 order sharing the table. Left PENDING (never captured) and
      // owned by another customer, so it moves no money figure — it is here to
      // prove both kinds round-trip through the same table.
      order({ id: "ORD-AUTH1", amount: 500 }),
    ],
    "reporting",
    ["reporting"],
  );
});

describe("getPaymentAggregates", () => {
  it("never sums different currencies together", async () => {
    const store = await storePromise;
    const { revenue } = await store.getPaymentAggregates();

    const currencies = revenue.map((r) => r.currency).sort();
    expect(currencies).toEqual(["EUR", "USD"]);

    const usd = revenue.find((r) => r.currency === "USD")!;
    const eur = revenue.find((r) => r.currency === "EUR")!;
    // USD gross = completed (100 + 50) + later-refunded capture (25)
    // + partially-refunded capture (60); the EUR 40 must not leak in,
    // and the unsettled eCheck (15) counts nowhere.
    expect(usd.gross).toBe(235);
    expect(eur.gross).toBe(40);
  });

  it("models refunds without double-counting the reversal row", async () => {
    const store = await storePromise;
    const { revenue } = await store.getPaymentAggregates();
    const usd = revenue.find((r) => r.currency === "USD")!;

    // Full refund counts its capture amount (25); the partial counts only
    // its running refunded total (20), never the whole capture.
    expect(usd.refunded).toBe(45);
    // fees: 3 + 1.5 + 1 deducted, 1 reversed by the refund.
    // Exact, not approximate: these figures are rounded to minor units in
    // SQL and again where they are combined, so a float artefact here is a
    // bug the UI and the MCP tools would print verbatim.
    expect(usd.fees).toBe(4.5);
    expect(usd.net).toBe(235 - 45 - 4.5);
  });

  it("counts only currently-completed positive payments", async () => {
    const store = await storePromise;
    const { completedPayments } = await store.getPaymentAggregates();
    // USD-1, USD-2, EUR-1 — not the refunded, partially refunded, denied,
    // pending, unsettled, or negative rows
    expect(completedPayments).toBe(3);
  });

  it("excludes denied and pending rows from every money figure", async () => {
    const store = await storePromise;
    const { revenue } = await store.getPaymentAggregates();
    const usd = revenue.find((r) => r.currency === "USD")!;
    // 10 (denied), 5 (pending), and 15 (unsettled eCheck) appear nowhere
    expect(usd.gross).toBe(235);
  });
});

describe("customer summaries", () => {
  it("keeps per-customer spend separated by currency", async () => {
    const store = await storePromise;
    const page = await store.getCustomerSummariesPage(10, 0);
    const buyer = page.find((c) => c.email === "buyer@example.com")!;

    expect(buyer.spend).toEqual([
      // 100 + 50 completed, plus the kept 40 of the partially-refunded 60
      { currency: "USD", total: 190 },
      { currency: "EUR", total: 40 },
    ]);
    expect(buyer.paymentCount).toBe(9);
    expect(buyer.completedPaymentCount).toBe(3);
  });
});

describe("payment kinds", () => {
  it("round-trips a reporting row with no intent and its reference pair", async () => {
    const store = await storePromise;
    const row = await store.getPaymentById("USD-1");

    expect(row?.kind).toBe("transaction");
    // The invariant this refactor exists for: a synced row carries no intent,
    // not even a defaulted "CAPTURE".
    expect(row).not.toHaveProperty("intent");
  });

  it("preserves paypal_reference_id and its type verbatim", async () => {
    const store = await storePromise;
    await store.insertPayment(
      tx({
        id: "TXN-REF1",
        amount: 12,
        paypalReferenceId: SAMPLE_TRANSACTIONS.referencedOrder,
        paypalReferenceType: "ODR",
      }),
      "reporting",
    );
    await store.insertPayment(
      tx({
        id: "TXN-REF2",
        amount: 12,
        // A non-order reference must NOT be presented as an order id.
        paypalReferenceId: SAMPLE_SUBSCRIBERS.chen,
        paypalReferenceType: "SUB",
      }),
      "reporting",
    );

    const ordr = await store.getPaymentById("TXN-REF1");
    const sub = await store.getPaymentById("TXN-REF2");
    expect(ordr).toMatchObject({
      kind: "transaction",
      paypalReferenceId: SAMPLE_TRANSACTIONS.referencedOrder,
      paypalReferenceType: "ODR",
    });
    expect(sub).toMatchObject({
      kind: "transaction",
      paypalReferenceId: SAMPLE_SUBSCRIBERS.chen,
      paypalReferenceType: "SUB",
    });
  });

  it("keeps a real intent on an Orders v2 order", async () => {
    const store = await storePromise;
    const row = await store.getPaymentById("ORD-AUTH1");
    expect(row).toMatchObject({ kind: "order", intent: "AUTHORIZE" });
  });

  it("getOrderById refuses a reporting row", async () => {
    const store = await storePromise;
    // Orders v2 endpoints must not act on a transaction: it has no order
    // lifecycle to advance.
    expect(await store.getOrderById("USD-1")).toBeNull();
    expect(await store.getOrderById("ORD-AUTH1")).not.toBeNull();
  });
});

describe("money precision", () => {
  it("reports sums to the cent instead of a float artefact", async () => {
    const store = await storePromise;
    // A currency of its own, so this dataset cannot disturb the counts the
    // cases above assert. Every figure here is exact in decimal and none of
    // them is exact in binary floating point: 0.1 + 0.2 is the textbook
    // 0.30000000000000004, and 0.07 + 0.01 is 0.08000000000000002.
    await store.insertPayment(
      tx({ id: "GBP-1", amount: 0.1, currency: "GBP", fee: -0.07 }),
      "reporting",
    );
    await store.insertPayment(
      tx({ id: "GBP-2", amount: 0.2, currency: "GBP", fee: -0.01 }),
      "reporting",
    );

    const { revenue } = await store.getPaymentAggregates();
    const gbp = revenue.find((r) => r.currency === "GBP")!;

    expect(gbp.gross).toBe(0.3);
    expect(gbp.fees).toBe(0.08);
    expect(gbp.refunded).toBe(0);
    expect(gbp.net).toBe(0.22);

    // The same guarantee on the per-customer figure the profile page shows.
    const page = await store.getCustomerSummariesPage(50, 0);
    const buyer = page.find((c) => c.email === "buyer@example.com")!;
    expect(buyer.spend).toContainEqual({ currency: "GBP", total: 0.3 });
  });
});

describe("a refund larger than its capture", () => {
  it("counts the capture as fully returned rather than more than it took", async () => {
    const store = await storePromise;
    // A currency and a customer of their own, and appended last: the
    // per-currency figures above cannot see these rows, while
    // completedPayments is cross-currency, so this case adds to the table
    // only after the cases that count it have run. Same order dependency as
    // the money precision case above, and the same reason.
    //
    // Nothing computes this pair: the emulator's refund handlers cap at the
    // remaining balance (payments.ts refuses more, disputes.ts clamps to
    // it) and the Transaction Search sync writes no refundedAmount at all
    // (lib/paypal-api.ts). Nothing enforces it either: refunded_amount is
    // REAL NOT NULL DEFAULT 0 with no CHECK, and PARTIALLY_REFUNDED
    // round-trips from older PayPal Emulator versions, so a stored row can hold it
    // and this read has to answer for it (#319). Unclamped, `refunded`
    // claims 35 came back out of a 20 capture, so `net` reads 35 against a
    // currency whose only untouched payment was 50: the account appears to
    // have lost money on a payment it was paid for.
    for (const row of [
      tx({
        id: "CAD-KEPT",
        amount: 50,
        currency: "CAD",
        customer: "over.refunded@example.com",
      }),
      tx({
        id: "CAD-OVER",
        amount: 20,
        currency: "CAD",
        customer: "over.refunded@example.com",
        status: "PARTIALLY_REFUNDED",
        refundedAmount: 35,
      }),
    ]) {
      await store.insertPayment(row, "reporting");
    }

    const { revenue } = await store.getPaymentAggregates();
    const cad = revenue.find((r) => r.currency === "CAD")!;

    // Both captures are gross; the refund is capped at the 20 it came from,
    // which is the same clamp the spend figures apply from the other side:
    // kept plus returned equals what was captured, per row.
    expect(cad.gross).toBe(70);
    expect(cad.refunded).toBe(20);
    expect(cad.net).toBe(50);

    // And the customer's spend over the same rows: 50 kept, nothing negative.
    const records = await store.getCustomerRecords("over.refunded@example.com");
    expect(records.spend).toEqual([
      { currency: "CAD", total: 50, completed: 1 },
    ]);
  });
});
