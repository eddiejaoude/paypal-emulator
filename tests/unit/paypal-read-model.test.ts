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
 *   • an id is PayPal Emulator's row key, and PayPal's `transaction_id` is a fallback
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
 * decision, not a stub's echo. The pre-sync states the shipped samples cannot
 * express are held in paypal-presync-rules.test.ts, over a fixture (#364).
 *
 * Every import of the module under test is deferred, the pattern the other
 * store-touching specs here use: the temp data directory has to be in the
 * environment before `lib/db` first reads it (belt and braces since #285,
 * which made that resolution per use).
 */
import { afterEach, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import { mockPayments, mockSubscribers } from "@/lib/mock";
import {
  SAMPLE_EMAILS,
  SAMPLE_NAMES,
  SAMPLE_ORDERS,
  SAMPLE_TRANSACTIONS,
} from "@/lib/sample-ids";
import type { ReceivedEvent } from "@/lib/webhook-store";
import { PAYMENT_SOURCES } from "@/types";
import type {
  Order,
  PaymentRecord,
  PaymentSource,
  PaymentTimelineEvent,
  PaymentTransaction,
} from "@/types";
import type { SearchItem } from "@/app/api/paypal-emulator/search/route";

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
  listPaymentFacets,
  listPayments,
  listPaymentsWithTimelinePage,
} = await import("@/lib/paypal");
const store = await import("@/lib/sync-store");
const { getDb } = await import("@/lib/db");
const webhooks = await import("@/lib/webhook-store");
const { GET: searchGet } =
  await import("@/app/api/paypal-emulator/search/route");

/**
 * A stored reporting row. `rowKey` is PayPal Emulator's key, `transactionId` PayPal's.
 * `overrides` is how a case states the one field it is about — the status the
 * timeline ladder reads, say — without a second seeding path per case.
 */
function storedRow(
  rowKey: string,
  transactionId: string,
  amount = 10,
  currency = "USD",
  overrides: Partial<PaymentTransaction> = {},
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
    ...overrides,
  };
}

/**
 * A stored Orders v2 order — the other `kind` the timeline ladder branches
 * on. `intent` is required by the type and the ladder reads it only for the
 * creation entry's detail, so CAPTURE stands unless a case says otherwise.
 */
function storedOrder(
  id: string,
  status: Order["status"],
  overrides: Partial<Order> = {},
): Order {
  return {
    kind: "order",
    id,
    status,
    intent: "CAPTURE",
    amount: 40,
    currency: "USD",
    customer: "stored.buyer@example.com",
    createdAt: "2026-03-01T00:00:00.000Z",
    ...overrides,
  };
}

/**
 * Put the store into the state a finished sync leaves, with `rows` in it.
 *
 * `source` is the provenance the rows really carry: Transaction Search
 * publishes reporting rows, and an order can only have reached an offline
 * store from the emulator (lib/emulator/seed.ts). Either way the call owns
 * every source, so afterwards the table holds `rows` and nothing else.
 */
async function afterSync(
  rows: PaymentRecord[],
  source: PaymentSource = "reporting",
): Promise<void> {
  await store.replacePayments(rows, source, PAYMENT_SOURCES);
  await store.setSyncMeta("transactions", rows.length);
}

/**
 * The timeline the payment page reads for one stored row. A missing row is
 * thrown rather than returned as an empty list: every case below asserts the
 * entries, and "no such payment" would satisfy an assertion about absence.
 */
async function timelineOf(id: string): Promise<PaymentTimelineEvent[]> {
  const payment = await getPaymentWithTimeline(id);
  if (!payment) throw new Error(`nothing stored under ${id}`);
  return payment.timeline;
}

/**
 * One stored delivery. The ids a timeline matches on are read out of the
 * body at insert time (lib/event-mapping), so the body carries them where
 * PayPal puts them rather than the columns being written by hand.
 */
function delivery(opts: {
  id: string;
  type: string;
  receivedAt: string;
  resource: Record<string, unknown>;
  latencyMs: number;
}): ReceivedEvent {
  return {
    id: opts.id,
    type: opts.type,
    receivedAt: opts.receivedAt,
    headers: { "paypal-transmission-id": opts.id },
    rawBody: JSON.stringify({
      id: opts.id,
      event_type: opts.type,
      resource: opts.resource,
    }),
    forwarded: true,
    attempts: [
      {
        timestamp: opts.receivedAt,
        targetUrl: "http://127.0.0.1:4000/webhooks",
        status: 200,
        latencyMs: opts.latencyMs,
      },
    ],
    verification: "paypal-emulator-signed",
    origin: "local",
  };
}

afterEach(async () => {
  // Each case declares its own dataset, so the sync marker cannot leak into
  // the next one: with it left set, every "before a sync" case would silently
  // become a "stored, and empty" case and pass for the wrong reason.
  await store.clearSyncMeta();
  // Every source, not just the sync's own: an order reaches the store as an
  // emulator row, and a delete scoped to `reporting` would leave it for the
  // next case to read.
  await store.replacePayments([], "reporting", PAYMENT_SOURCES);
  // Webhook deliveries are deliberately NOT cleared, and that is inert
  // rather than an oversight: the two rows the ordering case seeds match
  // only its own order and capture ids, the pre-sync cases after it read no
  // events at all, and the table lives in this file's own tempDataDir, so
  // nothing outside can see them. A later case that asserts over the whole
  // event table is what would change that, and it should clear them here.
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

  it("indexes the sample set for search before any sync, as the pages read it", async () => {
    // The emulator half of #1061: the search route now reads through
    // listPayments and listSubscribers, so offline and unsynced it must still
    // index the samples rather than an empty store.
    const res = await searchGet(loopbackRequest("/api/paypal-emulator/search"));
    expect(res.status).toBe(200);
    const items = (await res.json()) as SearchItem[];

    expect(
      items
        .filter((i) => i.type === "order" || i.type === "transaction")
        .map((i) => i.id),
    ).toEqual(mockPayments.map((p) => p.id));
    expect(
      items.filter((i) => i.type === "subscriber").map((i) => i.id),
    ).toEqual(mockSubscribers.map((s) => s.id));
  });

  it("indexes the stored rows for search once a sync has happened, and only those", async () => {
    await afterSync([storedRow("ROW-1", "TXN-1")]);

    const res = await searchGet(loopbackRequest("/api/paypal-emulator/search"));
    const items = (await res.json()) as SearchItem[];

    expect(
      items
        .filter((i) => i.type === "order" || i.type === "transaction")
        .map((i) => i.id),
    ).toEqual(["ROW-1"]);
    // Any sync turns the sample subscribers off too: listSubscribers asks
    // samplesStandIn(hasSynced), not whether subscribers in particular synced.
    expect(
      items.filter((i) => i.type === "subscriber").map((i) => i.id),
    ).toEqual([]);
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

  it("clamps a refund larger than its capture instead of subtracting from another payment", async () => {
    // A stored row is the only place this pair can exist, and nothing
    // computes it: the emulator's refund handlers cap at the remaining
    // balance (payments.ts refuses more, disputes.ts clamps to it) and the
    // Transaction Search sync writes no refundedAmount at all
    // (lib/paypal-api.ts, lib/transaction-status.ts, which maps only
    // D/P/S/V). Nothing enforces it either: the column is REAL NOT NULL
    // DEFAULT 0 with no CHECK and the status round-trips from older PayPal Emulator
    // versions, so a migrated database can hold it and the read has to
    // answer for it (#319). Seeded here for the same reason the store is
    // seeded rather than mocked: what is under test is the SQL. The
    // pre-sync `spendByCurrency` skip is held over a fixture in
    // paypal-presync-rules.test.ts, since the shipped samples cannot express
    // the case (#364).
    //
    // 40 USD kept, beside a 10 USD capture with 25 refunded against it.
    // Unfloored, that row contributes -15 to the same `GROUP BY currency`
    // sum and the profile reads 25: money no payment in the account
    // explains, and wrong about the 40 that was never refunded.
    //
    // The equal-refund row is the other side of the clamp, and it is EUR so
    // that "nothing kept" is observable: its currency has no other payment
    // in it, so a zero must produce no spend row at all rather than hide
    // inside the USD total.
    await afterSync([
      storedRow("ROW-KEPT", "TXN-KEPT", 40),
      storedRow("ROW-OVER", "TXN-OVER", 10, "USD", {
        status: "PARTIALLY_REFUNDED",
        refundedAmount: 25,
      }),
      storedRow("ROW-EVEN", "TXN-EVEN", 30, "EUR", {
        status: "PARTIALLY_REFUNDED",
        refundedAmount: 30,
      }),
    ]);

    // One dataset, both stored sums: the profile reads getCustomerRecords
    // and the list reads getCustomerSummariesPage. They share
    // CUSTOMER_SPEND_SQL now, so the two assertions below cannot fail
    // independently today: the second is here because these were two
    // copies of the expression until #319, and a copy that comes back
    // WITHOUT the clamp is the edit that has to be caught.
    const profile = await getCustomer("stored.buyer@example.com");
    const { customers } = await listCustomersPage(1, 50);
    const listed = customers.find(
      (c) => c.email === "stored.buyer@example.com",
    );

    expect(profile?.spend).toEqual([
      { currency: "USD", total: 40, completed: 1 },
    ]);
    expect(listed?.spend).toEqual([{ currency: "USD", total: 40 }]);
    // The over-refunded row is still history: three payments, one completed.
    expect(profile?.totals.payments).toBe(3);
    expect(listed?.paymentCount).toBe(3);
    expect(profile?.totals.completedPayments).toBe(1);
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

  // The picker names a customer the way the Payments list does, so the
  // payer's name has to reach it from both datasets, not just the email
  // (#1090). The label itself is held in
  // tests/component/simulate-dispute-picker.test.tsx.
  it("carries the payer's name before a sync, and none where the sample has none", async () => {
    const choices = await listCompletedOrderChoices(50);
    const byId = new Map(choices.map((choice) => [choice.id, choice]));

    expect(byId.get(SAMPLE_ORDERS.euro)).toMatchObject({
      customer: SAMPLE_EMAILS.fischer,
      customerName: SAMPLE_NAMES.fischer,
    });
    expect(byId.get(SAMPLE_ORDERS.chenCaptured)).toMatchObject({
      customer: SAMPLE_EMAILS.chen,
    });
    expect(byId.get(SAMPLE_ORDERS.chenCaptured)?.customerName).toBeUndefined();
  });

  it("carries the stored payer's name, and an empty stored name as none", async () => {
    await afterSync(
      [
        storedOrder("ORD-CHOICE-NAMED", "COMPLETED", {
          customer: "ada@example.com",
          customerName: "Ada Lovelace",
        }),
        storedOrder("ORD-CHOICE-EMAIL", "COMPLETED", {
          customer: "grace@example.com",
        }),
        // Boundary: observed before a payer approved it, so neither field.
        storedOrder("ORD-CHOICE-NOBODY", "COMPLETED", {
          customer: "",
          customerName: "",
        }),
      ],
      "emulator",
    );

    const choices = await listCompletedOrderChoices(50);

    expect(
      Object.fromEntries(
        choices.map((choice) => [
          choice.id,
          [choice.customer, choice.customerName],
        ]),
      ),
    ).toEqual({
      "ORD-CHOICE-NAMED": ["ada@example.com", "Ada Lovelace"],
      "ORD-CHOICE-EMAIL": ["grace@example.com", undefined],
      "ORD-CHOICE-NOBODY": ["", undefined],
    });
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

describe("the status a timeline claims", () => {
  // Reporting rows and orders walk different ladders in buildTimeline, and
  // the split is the contract: a Transaction Search row reports how a
  // transaction ENDED (status S/V/P/D), never WHAT the event was — that
  // would take transaction_event_code, which PayPal Emulator does not persist. So a
  // reporting row never gets an orders-style capture step, and "captured" on
  // one would be an event PayPal never reported.

  it("gives a reversed reporting row its reversal and no capture step at all", async () => {
    await afterSync([
      storedRow("ROW-REVERSED", "TXN-REVERSED", 30, "USD", {
        status: "REFUNDED",
      }),
    ]);

    // The absence is the rule: the orders ladder answers REFUNDED with a
    // capture followed by a refund, and reading a reporting row through it
    // invents the capture.
    expect((await timelineOf("ROW-REVERSED")).map((e) => e.label)).toEqual([
      "Transaction recorded",
      "Transaction reversed",
    ]);
  });

  it("names the refunded amount against the total on a legacy partially refunded row", async () => {
    await afterSync([
      storedRow("ROW-PARTIAL", "TXN-PARTIAL", 30, "USD", {
        status: "PARTIALLY_REFUNDED",
        refundedAmount: 12,
      }),
    ]);

    const timeline = await timelineOf("ROW-PARTIAL");

    expect(timeline.map((e) => e.label)).toEqual([
      "Transaction recorded",
      "Partially refunded",
    ]);
    // Both numbers and which way round they go: "$30.00 of $12.00" says the
    // buyer was given back more than they paid, and still reads as money.
    expect(timeline[1]?.detail).toBe("$12.00 of $30.00 refunded so far");
  });

  it("reports nothing refunded, not the whole amount, when the row carries no refunded total", async () => {
    // `refundedAmount` is optional and a row migrated from an older PayPal Emulator
    // arrives without one (it reads back as undefined — lib/sync-store,
    // rowToPayment). Falling back to the payment's own amount would tell the
    // developer the entire capture came back.
    await afterSync([
      storedRow("ROW-PARTIAL-NA", "TXN-PARTIAL-NA", 30, "USD", {
        status: "PARTIALLY_REFUNDED",
      }),
    ]);

    expect((await timelineOf("ROW-PARTIAL-NA"))[1]?.detail).toBe(
      "$0.00 of $30.00 refunded so far",
    );
  });

  it("says denied for a refused reporting row, the word Transaction Search uses", async () => {
    // Same status as an order's, different vocabulary: an order was
    // "declined" by an instrument, a reporting row was "denied by PayPal or
    // merchant rules" and names status D, which is all the reporting API
    // said.
    await afterSync([
      storedRow("ROW-DENIED", "TXN-DENIED", 30, "USD", {
        status: "DECLINED",
      }),
    ]);

    expect((await timelineOf("ROW-DENIED")).map((e) => e.label)).toEqual([
      "Transaction recorded",
      "Transaction denied",
    ]);
  });

  it("falls through to pending for PENDING_SETTLEMENT, which the reporting ladder does not name", async () => {
    // PENDING_SETTLEMENT is legacy on a reporting row: types/index.ts keeps
    // it in TransactionStatus so a migrated database round-trips, and the
    // reporting ladder has no arm for it. It is the status that proves the
    // fallthrough is a real answer — pending — rather than nothing, which
    // would leave the page with a creation entry and no outcome.
    await afterSync([
      storedRow("ROW-SETTLING", "TXN-SETTLING", 30, "USD", {
        status: "PENDING_SETTLEMENT",
      }),
    ]);

    expect((await timelineOf("ROW-SETTLING")).map((e) => e.label)).toEqual([
      "Transaction recorded",
      "Transaction pending",
    ]);
  });

  // One row per arm the ORDERS ladder distinguishes, each asserting the whole
  // timeline: the creation entry is the order-shaped one, and the status
  // resolves to exactly one lifecycle entry. The two refund arms carry money
  // and get their own cases below.
  const ORDER_ARMS: ReadonlyArray<[Order["status"], string]> = [
    ["COMPLETED", "Payment captured"],
    ["PENDING_SETTLEMENT", "Capture pending settlement"],
    ["VOIDED", "Authorization voided"],
    ["DECLINED", "Payment declined"],
    ["AUTHORIZED", "Payment authorized"],
    ["APPROVED", "Approved by buyer"],
    ["PENDING", "Awaiting payer approval"],
  ];

  it.each(ORDER_ARMS)(
    "answers an order in %s with its creation entry and that arm alone",
    async (status, label) => {
      await afterSync([storedOrder("ORD-ARM", status)], "emulator");

      expect((await timelineOf("ORD-ARM")).map((e) => e.label)).toEqual([
        "Order created",
        label,
      ]);
    },
  );

  it("shows a refunded order's capture before its refund, both for the full amount", async () => {
    await afterSync(
      [storedOrder("ORD-REFUNDED", "REFUNDED", { amount: 89 })],
      "emulator",
    );

    const timeline = await timelineOf("ORD-REFUNDED");

    // The capture is the entry a "say it was refunded, once" edit drops.
    // Money left the buyer before it came back, and a timeline that shows
    // only the refund reads as a payment that never happened.
    expect(timeline.map((e) => e.label)).toEqual([
      "Order created",
      "Payment captured",
      "Refunded",
    ]);
    expect(timeline[1]?.detail).toBe("$89.00 captured");
    expect(timeline[2]?.detail).toBe("Full refund of $89.00");
  });

  it("keeps the capture and names only the part refunded on a partially refunded order", async () => {
    await afterSync(
      [
        storedOrder("ORD-PART", "PARTIALLY_REFUNDED", {
          amount: 89,
          refundedAmount: 20,
        }),
      ],
      "emulator",
    );

    const timeline = await timelineOf("ORD-PART");

    expect(timeline.map((e) => e.label)).toEqual([
      "Order created",
      "Payment captured",
      "Partially refunded",
    ]);
    // The captured entry still states the whole capture, and the refund
    // entry the part: $89.00 against $89.00 would say the order is closed.
    expect(timeline[1]?.detail).toBe("$89.00 captured");
    expect(timeline[2]?.detail).toBe("$20.00 of $89.00 refunded so far");
  });

  it("returns entries oldest first, including webhooks the store hands back newest first", async () => {
    const orderId = "ORD-WEBHOOKS";
    await afterSync(
      [
        storedOrder(orderId, "COMPLETED", {
          amount: 89,
          createdAt: "2026-03-01T09:00:00.000Z",
        }),
      ],
      "emulator",
    );
    // Two deliveries on one order, and getEvents() reads newest first, so the
    // approval is appended AFTER the capture it preceded. Chronology is what
    // the timeline is for: unsorted, the page tells the story backwards.
    await webhooks.addEvent(
      delivery({
        id: "WH-ORDER-APPROVED",
        type: "CHECKOUT.ORDER.APPROVED",
        receivedAt: "2026-03-01T09:02:00.000Z",
        resource: { id: orderId },
        latencyMs: 40,
      }),
    );
    await webhooks.addEvent(
      delivery({
        id: "WH-CAPTURE-COMPLETED",
        type: "PAYMENT.CAPTURE.COMPLETED",
        receivedAt: "2026-03-01T09:05:00.000Z",
        resource: {
          id: "CAP-WEBHOOKS",
          supplementary_data: { related_ids: { order_id: orderId } },
        },
        latencyMs: 55,
      }),
    );

    const timeline = await timelineOf(orderId);

    // Details rather than labels: both deliveries render as "Webhook fired",
    // so only what each one says can show which came back first.
    expect(timeline.map((e) => e.detail)).toEqual([
      "Intent: CAPTURE · $89.00",
      "$89.00 captured",
      "CHECKOUT.ORDER.APPROVED → DELIVERED (40ms)",
      "PAYMENT.CAPTURE.COMPLETED → DELIVERED (55ms)",
    ]);
  });
});

describe("a search before the first sync", () => {
  // The pre-sync filter mirrors paymentWhere() in lib/sync-store so a search
  // behaves the same either side of a sync (#317 holds the stored half).
  // Nothing here seeds the store: the absent sync marker is what selects the
  // sample branch, and afterEach is what keeps it absent.

  it("finds a reporting row by PayPal Emulator's row key and by PayPal's transaction id", async () => {
    const rowKey = (await getPayment(SAMPLE_TRANSACTIONS.completed))?.id ?? "";

    const byRowKey = await listPaymentsWithTimelinePage(1, 10, { q: rowKey });
    const byTransactionId = await listPaymentsWithTimelinePage(1, 10, {
      q: SAMPLE_TRANSACTIONS.completed,
    });

    expect(byRowKey.payments.map((p) => p.id)).toEqual([rowKey]);
    // Held on the promise, not on a clause. A developer pastes the
    // transaction id from the PayPal dashboard, never PayPal Emulator's derived key,
    // and an empty page is the wrong answer. A reporting row's key starts
    // with its transaction id (lib/payment-key.ts, transactionRowKey), so
    // the `p.id` clause is what answers this query; #364 removed the
    // separate transaction_id clause that could never decide anything.
    expect(byTransactionId.payments.map((p) => p.id)).toEqual([rowKey]);
  });

  it("finds a buyer by email and by display name, which are not the same string", async () => {
    // "lena.fischer@email.com" does not contain "lena fischer", so neither
    // query can be answered by the other's column: the name clause is load
    // bearing for the developer who searches for the person, not the address.
    const byEmail = await listPaymentsWithTimelinePage(1, 20, {
      q: SAMPLE_EMAILS.fischer,
    });
    const byName = await listPaymentsWithTimelinePage(1, 20, {
      q: SAMPLE_NAMES.fischer,
    });

    expect(byEmail.payments.map((p) => p.id)).toEqual([SAMPLE_ORDERS.euro]);
    expect(byName.payments.map((p) => p.id)).toEqual([SAMPLE_ORDERS.euro]);
  });

  it("answers a query nothing matches with an empty page and a total of zero", async () => {
    // Not a full page: a filter that drops an unmatched `q` on the floor
    // shows the developer every payment they have and calls it a result.
    const page = await listPaymentsWithTimelinePage(1, 10, {
      q: "buyer-who-never-paid",
    });

    expect(page.payments).toEqual([]);
    expect(page.total).toBe(0);
  });

  it("includes a row created on the `to` date, and excludes it from the day after", async () => {
    // Two sample orders sit on 2026-06-13, one in the morning and one in the
    // evening (lib/mock.ts). `to` is inclusive of the whole day, so a cutoff
    // compared against the bare date drops both — the off-by-one that makes
    // "today" look empty until tomorrow.
    const sameDay = await listPaymentsWithTimelinePage(1, 20, {
      from: "2026-06-13",
      to: "2026-06-13",
    });

    expect([...sameDay.payments.map((p) => p.id)].sort()).toEqual(
      [SAMPLE_ORDERS.sharmaCaptured, SAMPLE_ORDERS.wrightVoided].sort(),
    );
    expect(sameDay.total).toBe(2);

    // And the other side of each bound: a day later excludes the evening
    // row, a day earlier excludes the morning one.
    const dayAfter = await listPaymentsWithTimelinePage(1, 20, {
      from: "2026-06-14",
    });
    const dayBefore = await listPaymentsWithTimelinePage(1, 20, {
      to: "2026-06-12",
    });

    expect(dayAfter.payments.map((p) => p.id)).not.toContain(
      SAMPLE_ORDERS.wrightVoided,
    );
    expect(dayBefore.payments.map((p) => p.id)).not.toContain(
      SAMPLE_ORDERS.sharmaCaptured,
    );
  });

  it("reports the filtered total rather than the page length, and runs out rather than wrapping", async () => {
    const filters = { q: SAMPLE_EMAILS.chen };
    const everything = await listPaymentsWithTimelinePage(1, 20, filters);
    expect(everything.payments.length).toBeGreaterThan(2);

    const first = await listPaymentsWithTimelinePage(1, 2, filters);
    const past = await listPaymentsWithTimelinePage(3, 2, filters);

    // The count the pager renders is how many rows MATCHED, not how many
    // this page carries: equal to the page size, it reads as one page and
    // the rest of the buyer's history is unreachable.
    expect(first.payments.length).toBe(2);
    expect(first.total).toBe(everything.payments.length);
    expect(past.payments).toEqual([]);
    expect(past.total).toBe(everything.payments.length);
  });

  it("carries each sample row's own timeline, and an empty one where the samples have none", async () => {
    const captured = await listPaymentsWithTimelinePage(1, 5, {
      q: SAMPLE_ORDERS.chenCaptured,
    });

    expect(captured.payments[0]?.timeline.map((e) => e.label)).toEqual([
      "Order created",
      "Payer approved",
      "Payment captured",
      "Webhook fired",
    ]);

    // Three sample orders have no entry in mockPaymentTimelines at all. The
    // row still has to arrive with a list: a timeline of `undefined` throws
    // on the .map the row renders it with.
    const untimelined = await listPaymentsWithTimelinePage(1, 5, {
      q: SAMPLE_ORDERS.sharmaCaptured,
    });

    expect(untimelined.payments.map((p) => p.id)).toEqual([
      SAMPLE_ORDERS.sharmaCaptured,
    ]);
    expect(untimelined.payments[0]?.timeline).toEqual([]);
  });
});

describe("the status, type and currency chips", () => {
  // The pre-sync branch mirrors paymentWhere() for these three as it does
  // for q/from/to, so a chip narrows the same rows before and after the
  // seed. Each case asserts the page AND the total: the pager renders the
  // total, and a filter applied to one but not the other shows "3 matching
  // payments" over a full page.
  const everyRow = mockPayments.length + 10;

  it.each([
    [
      "status",
      { status: "COMPLETED" as const },
      (p: PaymentRecord) => p.status === "COMPLETED",
    ],
    [
      "type",
      { kind: "order" as const },
      (p: PaymentRecord) => p.kind === "order",
    ],
    [
      "type",
      { kind: "transaction" as const },
      (p: PaymentRecord) => p.kind === "transaction",
    ],
    [
      "currency",
      { currency: "EUR" },
      (p: PaymentRecord) => p.currency === "EUR",
    ],
  ])(
    "narrows the sample set by %s, %o, and counts what matched",
    async (_, filters, keep) => {
      const expected = mockPayments.filter(keep).map((p) => p.id);
      // The sample set has to be able to express the case: none, or all,
      // would pass against a filter that does nothing.
      expect(expected.length).toBeGreaterThan(0);
      expect(expected.length).toBeLessThan(mockPayments.length);

      const page = await listPaymentsWithTimelinePage(1, everyRow, filters);

      expect(page.payments.map((p) => p.id)).toEqual(expected);
      expect(page.total).toBe(expected.length);
    },
  );

  it("composes the chips with each other and with search, before the first sync", async () => {
    const expected = mockPayments
      .filter(
        (p) =>
          p.kind === "order" &&
          p.status === "COMPLETED" &&
          p.currency === "USD" &&
          p.customer === SAMPLE_EMAILS.chen,
      )
      .map((p) => p.id);
    expect(expected.length).toBeGreaterThan(0);

    const page = await listPaymentsWithTimelinePage(1, everyRow, {
      q: SAMPLE_EMAILS.chen,
      status: "COMPLETED",
      kind: "order",
      currency: "USD",
    });

    expect(page.payments.map((p) => p.id)).toEqual(expected);
    expect(page.total).toBe(expected.length);
  });

  it("answers a chip no sample row matches with an empty page, not every row", async () => {
    const page = await listPaymentsWithTimelinePage(1, everyRow, {
      currency: "XTS",
    });

    expect(page.payments).toEqual([]);
    expect(page.total).toBe(0);
  });

  /** Two of each kind, two currencies, statuses spread across both. */
  const STORED: PaymentRecord[] = [
    storedRow("R-USD-DONE", "T-1", 10, "USD"),
    storedRow("R-EUR-BACK", "T-2", 20, "EUR", { status: "REFUNDED" }),
    storedOrder("O-EUR-DONE", "COMPLETED", { currency: "EUR" }),
    storedOrder("O-USD-VOID", "VOIDED"),
  ];

  it.each([
    ["status", { status: "COMPLETED" as const }, ["O-EUR-DONE", "R-USD-DONE"]],
    ["type", { kind: "order" as const }, ["O-EUR-DONE", "O-USD-VOID"]],
    ["type", { kind: "transaction" as const }, ["R-EUR-BACK", "R-USD-DONE"]],
    ["currency", { currency: "EUR" }, ["O-EUR-DONE", "R-EUR-BACK"]],
    [
      "every chip at once",
      { status: "COMPLETED" as const, kind: "order" as const, currency: "EUR" },
      ["O-EUR-DONE"],
    ],
    ["a status no row holds", { status: "DECLINED" as const }, []],
  ])(
    "narrows the stored rows by %s, %o, and counts what matched",
    async (_, filters, expected) => {
      await afterSync(STORED, "emulator");

      const page = await listPaymentsWithTimelinePage(1, 20, filters);

      expect(page.payments.map((p) => p.id).sort()).toEqual(expected);
      expect(page.total).toBe(expected.length);
    },
  );

  it("offers the statuses and kinds of the sample set before the first sync, in chip order", async () => {
    const facets = await listPaymentFacets();

    // Written out rather than re-derived, so a dropped sample status or a
    // change to the chip order fails here (lib/mock.ts is fixed).
    expect(facets.statuses).toEqual([
      "COMPLETED",
      "PENDING",
      "APPROVED",
      "AUTHORIZED",
      "VOIDED",
      "REFUNDED",
      "DECLINED",
    ]);
    expect(facets.kinds).toEqual(["order", "transaction"]);
  });

  it("offers the stored statuses and kinds after a sync, in chip order", async () => {
    await afterSync(STORED, "emulator");

    expect(await listPaymentFacets()).toEqual({
      statuses: ["COMPLETED", "VOIDED", "REFUNDED"],
      kinds: ["order", "transaction"],
    });
  });

  it("offers nothing after a sync that stored nothing, never the samples", async () => {
    await afterSync([]);

    expect(await listPaymentFacets()).toEqual({ statuses: [], kinds: [] });
  });

  it("reads a stored status the way the badge shows it, and any non-order kind as a transaction", () => {
    // rowToPayment shows an unknown status, and an order-only status on a
    // reporting row, as PENDING; a chip named after the raw text would
    // match a row the table labels differently.
    expect(
      store.paymentFacetsOf([
        { status: "SETTLING", kind: "legacy" },
        { status: "VOIDED", kind: "transaction" },
        { status: "COMPLETED", kind: "transaction" },
      ]),
    ).toEqual({ statuses: ["COMPLETED", "PENDING"], kinds: ["transaction"] });
  });

  it("lists under PENDING every row whose badge reads PENDING, and only those", async () => {
    // Rows only a legacy build or a hand edit can leave behind, since
    // paymentInsert takes a typed record: written to the column directly.
    await afterSync(
      [
        storedRow("R-PENDING", "T-1", 10, "USD", { status: "PENDING" }),
        storedRow("R-UNKNOWN", "T-2"),
        storedRow("R-VOIDED", "T-3"),
        storedOrder("O-VOIDED", "VOIDED"),
        storedRow("R-DONE", "T-4"),
      ],
      "emulator",
    );
    const db = await getDb();
    await db.execute({
      sql: "UPDATE synced_transactions SET status = ? WHERE row_key = ?",
      args: ["SETTLING", "R-UNKNOWN"],
    });
    await db.execute({
      sql: "UPDATE synced_transactions SET status = ? WHERE row_key = ?",
      args: ["VOIDED", "R-VOIDED"],
    });

    const pending = await listPaymentsWithTimelinePage(1, 20, {
      status: "PENDING",
    });
    const voided = await listPaymentsWithTimelinePage(1, 20, {
      status: "VOIDED",
    });

    expect(pending.payments.map((p) => p.id).sort()).toEqual([
      "R-PENDING",
      "R-UNKNOWN",
      "R-VOIDED",
    ]);
    // The badge is the contract: every row the chip lists reads PENDING.
    expect(pending.payments.map((p) => p.status)).toEqual([
      "PENDING",
      "PENDING",
      "PENDING",
    ]);
    expect(pending.total).toBe(3);
    // An order-only status matches the orders that hold it, not a
    // reporting row whose badge reads PENDING.
    expect(voided.payments.map((p) => p.id)).toEqual(["O-VOIDED"]);
    expect(voided.total).toBe(1);
  });
});
