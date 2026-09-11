/**
 * `lib/paypal.ts` decides two things on every dashboard read, and both were
 * uncovered at unit level: WHICH dataset answers (stored rows once a sync has
 * happened, the sample set before), and how one payment is resolved from the
 * id in a URL. #310 counted 157 uncovered lines and 342 missed branches there,
 * the largest hole in the repository.
 *
 * These are the boundaries a plausible bug lands on:
 *
 *   • "why am I seeing sample data" is this file's precedence, not a UI
 *     question, and the interesting case is a sync that stored NOTHING: the
 *     answer has to be empty rather than a fallback to fixtures, or a
 *     developer whose filters matched no transactions is shown fabricated
 *     rows as their account.
 *   • an id is Studio's row key, and PayPal's `transaction_id` is a fallback
 *     that must resolve only when it names exactly one row. One
 *     `transaction_id` can cover several reporting rows, and picking one
 *     arbitrarily would show the wrong money on a page whose URL looks right.
 *   • money is per currency and only what was kept: a refunded row, an
 *     authorized-not-captured order and a pending one must not reach a spend
 *     total, and two currencies must never be added together.
 *
 * Deliberately the pre-sync branch where the sample set can express the case,
 * and the stored branch where it cannot (the sample set has no
 * `transaction_id` collision, by construction). The synced half is seeded
 * through `lib/sync-store` rather than mocked, so what is under test is the
 * decision, not a stub's echo.
 *
 * Every import of the module under test is deferred, the pattern the other
 * store-touching specs here use: the temp data directory has to be in the
 * environment before `lib/db` first reads it (belt and braces since #285,
 * which made that resolution per use).
 */
import { afterEach, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import {
  SAMPLE_EMAILS,
  SAMPLE_ORDERS,
  SAMPLE_TRANSACTIONS,
} from "@/lib/sample-ids";
import type { PaymentTransaction } from "@/types";

tempDataDir("paypal-read-model", {
  environment: "offline",
  credentials: false,
});

// One import of each module, after the call above and before any case runs:
// the temp data directory has to be in the environment before `lib/db` first
// reads it. Hoisted rather than repeated per case, which said the same thing
// nineteen times.
const {
  countPaymentsForTransactionId,
  getCustomer,
  getPayment,
  getPaymentWithTimeline,
  listCompletedOrderChoices,
  listCustomersPage,
  listPayments,
} = await import("@/lib/paypal");
const store = await import("@/lib/sync-store");

/** A stored reporting row. `rowKey` is Studio's key, `transactionId` PayPal's. */
function storedRow(
  rowKey: string,
  transactionId: string,
  amount = 10,
  currency = "USD",
): PaymentTransaction {
  return {
    kind: "transaction",
    id: rowKey,
    transactionId,
    status: "COMPLETED",
    amount,
    currency,
    customer: "stored.buyer@example.com",
    createdAt: "2026-03-01T00:00:00.000Z",
  };
}

/** Put the store into the state a finished sync leaves, with `rows` in it. */
async function afterSync(rows: PaymentTransaction[]): Promise<void> {
  await store.replacePayments(rows, "reporting", ["reporting"]);
  await store.setSyncMeta("transactions", rows.length);
}

afterEach(async () => {
  // Each case declares its own dataset, so the sync marker cannot leak into
  // the next one: with it left set, every "before a sync" case would silently
  // become a "stored, and empty" case and pass for the wrong reason.
  await store.clearSyncMeta();
  await store.replacePayments([], "reporting", ["reporting"]);
});

describe("which dataset a read answers from", () => {
  it("uses the sample set before any sync", async () => {
    const rows = await listPayments();

    expect(rows.length).toBeGreaterThan(0);
    // The sample set's own reporting row, which no sync produced here.
    expect(rows.map((row) => row.customer)).toContain(
      SAMPLE_EMAILS.syncedBuyer,
    );
  });

  it("uses the stored rows once a sync has happened, and only those", async () => {
    await afterSync([storedRow("ROW-1", "TXN-1")]);

    const rows = await listPayments();

    expect(rows.map((row) => row.id)).toEqual(["ROW-1"]);
  });

  it("answers empty for a sync that stored nothing, never the sample set", async () => {
    // The state a developer reaches with filters that matched no
    // transactions. Falling back here would present fixtures as their
    // account, which is the report this precedence exists to prevent.
    await afterSync([]);

    expect(await listPayments()).toEqual([]);
  });

  it("honours a limit of zero rather than reading it as no limit", async () => {
    expect(await listPayments(0)).toEqual([]);
    expect((await listPayments(2)).length).toBe(2);
  });

  it("offers no sandbox sync hint on the emulator, where samples are the data", async () => {
    // The sibling of this precedence: an empty page on PayPal's sandbox has
    // to say whether a sync ever ran (lib/sync-status), and the emulator has
    // no sync to talk about, so each page keeps its own first-run copy.
    const { emptySyncedDataHint } = await import("@/lib/sync-status");

    expect(await emptySyncedDataHint("transactions")).toBeNull();
    await afterSync([]);
    expect(await emptySyncedDataHint("transactions")).toBeNull();
  });
});

describe("resolving the id in a URL", () => {
  it("takes a row key, and falls back to a transaction_id that names one row", async () => {
    const byTransactionId = await getPayment(SAMPLE_TRANSACTIONS.completed);
    expect(byTransactionId?.customer).toBe(SAMPLE_EMAILS.syncedBuyer);
    expect(
      await countPaymentsForTransactionId(SAMPLE_TRANSACTIONS.completed),
    ).toBe(1);

    // And the row key that same row carries resolves to the same row, which is
    // what makes a link stable across a sync.
    const rowKey = byTransactionId?.id ?? "";
    expect((await getPayment(rowKey))?.id).toBe(rowKey);
  });

  it("resolves nothing for an id no dataset holds", async () => {
    expect(await getPayment("ORD-NEVER-ISSUED")).toBeNull();
    expect(await countPaymentsForTransactionId("TXN-NEVER-ISSUED")).toBe(0);
  });

  it("refuses to pick one when a transaction_id covers several rows", async () => {
    // PayPal reports one transaction as several rows (a capture and its fee,
    // for instance). Resolving to the first would put one row's money on a
    // page the URL says is about the transaction; the count is what lets the
    // page offer the choice instead of a bare not-found.
    await afterSync([
      storedRow("ROW-A", "TXN-SHARED", 40),
      storedRow("ROW-B", "TXN-SHARED", 2),
    ]);

    expect(await getPayment("TXN-SHARED")).toBeNull();
    expect(await countPaymentsForTransactionId("TXN-SHARED")).toBe(2);
    // Each row is still reachable by its own key.
    expect((await getPayment("ROW-A"))?.amount).toBe(40);
  });
});

describe("the money on a customer profile", () => {
  it("counts what completed, not what was merely attempted", async () => {
    // The sample buyer has one COMPLETED row at 64 USD and one PENDING at
    // 180: a spend of 244 would be a figure PayPal never paid out.
    const customer = await getCustomer(SAMPLE_EMAILS.syncedBuyer);

    expect(customer?.spend).toEqual([
      { currency: "USD", total: 64, completed: 1 },
    ]);
    expect(customer?.totals.payments).toBe(2);
    expect(customer?.totals.completedPayments).toBe(1);
  });

  it("drops a refunded row from the total and keeps it in the history", async () => {
    const customer = await getCustomer(SAMPLE_EMAILS.kozlov);

    // 199 + 59 completed; the 199 that was refunded is not money kept.
    expect(customer?.spend).toEqual([
      { currency: "USD", total: 258, completed: 2 },
    ]);
    expect(customer?.payments.length).toBe(3);
    expect(customer?.totals.completedPayments).toBe(2);
    expect(customer?.totals.activeSubscriptions).toBe(1);
  });

  it("carries the currency the payment was in", async () => {
    // Nothing in this profile is USD, and a spend list that assumed one
    // currency would report the right number against the wrong symbol.
    const customer = await getCustomer(SAMPLE_EMAILS.fischer);

    expect(customer?.spend).toEqual([
      { currency: "EUR", total: 129.5, completed: 1 },
    ]);
  });

  it("never sums two currencies into one figure", async () => {
    // Seeded rather than read off the sample set, which has no customer with
    // two currencies: over that data a cross-summing implementation passed
    // this case, which is what a review of #317 measured. One buyer, 40 USD
    // and 70 EUR, and the answer has to be two entries, largest first, with
    // neither of them 110.
    //
    // Seeding it puts the STORED path under test, so this holds the SQL
    // aggregate (`GROUP BY currency` in lib/sync-store.ts) rather than the
    // in-memory one. The pre-sync half is held by the EUR-only customer
    // above, which fails when `spendByCurrency` ignores the currency key.
    await afterSync([
      storedRow("ROW-USD", "TXN-USD", 40),
      storedRow("ROW-EUR", "TXN-EUR", 70, "EUR"),
    ]);

    const customer = await getCustomer("stored.buyer@example.com");

    expect(customer?.spend).toEqual([
      { currency: "EUR", total: 70, completed: 1 },
      { currency: "USD", total: 40, completed: 1 },
    ]);
  });

  it("is still a customer with an authorization and no capture", async () => {
    // Authorized money is not captured money, so the spend list is empty
    // while the customer, their payment count and their live subscription all
    // exist. An empty spend must not read as "no such customer".
    const customer = await getCustomer(SAMPLE_EMAILS.acme);

    expect(customer?.spend).toEqual([]);
    expect(customer?.totals.payments).toBe(1);
    expect(customer?.totals.activeSubscriptions).toBe(1);
  });

  it("answers null for an email with no history at all", async () => {
    expect(await getCustomer("nobody@example.com")).toBeNull();
  });
});

describe("one page of customers", () => {
  it("partitions the list, and a page past the end is empty rather than wrapped", async () => {
    const everyone = await listCustomersPage(1, 100);
    expect(everyone.customers.length).toBe(everyone.total);
    expect(everyone.total).toBeGreaterThan(4);

    const first = await listCustomersPage(1, 4);
    const second = await listCustomersPage(2, 4);
    expect(first.customers.length).toBe(4);
    expect(first.total).toBe(everyone.total);
    // Offset by page, not restarted: an off-by-one in `(page - 1) * pageSize`
    // repeats or skips a row, and both look plausible in the UI.
    expect(second.customers.map((c) => c.email)).toEqual(
      everyone.customers.slice(4, 8).map((c) => c.email),
    );

    const past = await listCustomersPage(everyone.total + 1, 4);
    expect(past.customers).toEqual([]);
    expect(past.total).toBe(everyone.total);
  });
});

describe("the dispute simulator's order picker", () => {
  it("offers completed ORDERS only, never a completed reporting row", async () => {
    // A reporting transaction has no order lifecycle, so it cannot be
    // disputed. The sample set holds a COMPLETED one at 64 USD, which is the
    // row a status-only filter would offer.
    const choices = await listCompletedOrderChoices(50);

    const ids = choices.map((choice) => choice.id);

    // A named completed order is offered, and the completed reporting row's
    // own key is not: naming both rows is what makes this about the `kind`
    // filter rather than about a prefix or an amount.
    expect(ids).toContain(SAMPLE_ORDERS.chenCaptured);
    expect(ids).not.toContain(SAMPLE_TRANSACTIONS.completed);
  });

  it("caps at the limit it is given, including zero", async () => {
    expect((await listCompletedOrderChoices(2)).length).toBe(2);
    expect(await listCompletedOrderChoices(0)).toEqual([]);
  });
});

describe("the timeline a payment page shows", () => {
  it("carries the sample row's own timeline before a sync", async () => {
    const withTimeline = await getPaymentWithTimeline(
      SAMPLE_TRANSACTIONS.completed,
    );

    // The COMPLETED row's own timeline, not its PENDING sibling's: both are
    // this customer's reporting rows and a lookup keyed on the customer, or
    // on the wrong id, would hand back the other one's story.
    expect(withTimeline?.timeline.map((event) => event.label)).toEqual([
      "Transaction recorded",
      "Transaction completed",
    ]);
  });

  it("answers null for an id nothing holds, rather than an empty timeline", async () => {
    // An empty timeline is a real answer (a row nothing has happened to yet),
    // so it must not double as "no such payment".
    expect(await getPaymentWithTimeline("ORD-NEVER-ISSUED")).toBeNull();
  });

  it("builds one from stored rows after a sync", async () => {
    await afterSync([storedRow("ROW-T", "TXN-T", 25)]);

    const withTimeline = await getPaymentWithTimeline("ROW-T");

    expect(withTimeline?.amount).toBe(25);
    // Both entries, not just a non-empty list: the creation entry is
    // unconditional, so `length > 0` passed against a builder that dropped
    // the status entry entirely (measured in review of #317). What the page
    // shows is the outcome.
    expect(withTimeline?.timeline.map((event) => event.label)).toEqual([
      "Transaction recorded",
      "Transaction completed",
    ]);
  });
});
