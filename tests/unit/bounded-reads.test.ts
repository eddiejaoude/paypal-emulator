/**
 * Read-discipline regression tests: the pages that show a handful of rows
 * must READ a handful of rows.
 *
 * The store's own rule (app/api/paypal-emulator/search/route.ts) is that nothing loads
 * a whole table to slice it, and four places broke it: the Overview read
 * every payment and every event to render five of each, the sidebar activity
 * feed read three whole tables to render six items, every event read pulled
 * 200 raw bodies plus headers to display none of them, and the customer
 * profile read a repeat buyer's entire payment and subscription history.
 *
 * These cases assert against the SQL that actually ran, not just the values
 * returned — a `.slice(0, 5)` over a full-table read would satisfy the row
 * counts while re-introducing the bug.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type { Client, InStatement } from "@libsql/client";
import type * as LibSql from "@libsql/client";
import type {
  Dispute,
  Invoice,
  PaymentTransaction,
  PayoutBatch,
  PayoutItemStatus,
  Subscriber,
} from "@/types";
import type { ReceivedEvent } from "@/lib/webhook-store";
import { fmtCurrencyList } from "@/lib/format";
import { at } from "../support/at";

tempDataDir("bounded", { environment: "offline", credentials: false });
/** Every statement the store ran, newest last. */
let executed: { sql: string; args: unknown }[] = [];

// Wrap the real driver: the queries below genuinely run, they are just also
// recorded, so a test can assert what was asked of the database.
vi.mock("@libsql/client", async () => {
  const actual = await vi.importActual<typeof LibSql>("@libsql/client");
  return {
    ...actual,
    createClient: (config: Parameters<typeof actual.createClient>[0]) => {
      const client = actual.createClient(config);
      const execute = client.execute.bind(client);
      return Object.assign(client, {
        execute: (stmt: InStatement) => {
          executed.push(
            typeof stmt === "string"
              ? { sql: stmt, args: [] }
              : { sql: stmt.sql, args: stmt.args },
          );
          return execute(stmt);
        },
      }) as Client;
    },
  };
});

const ROWS = 12;

function payment(n: number): PaymentTransaction {
  return {
    kind: "transaction",
    id: `TXN-${String(n).padStart(2, "0")}`,
    transactionId: `TXN-${String(n).padStart(2, "0")}`,
    status: "COMPLETED",
    amount: 10 + n,
    currency: "USD",
    customer: `buyer${n}@example.com`,
    createdAt: `2026-08-${String(n + 1).padStart(2, "0")}T00:00:00.000Z`,
  };
}

function event(n: number): ReceivedEvent {
  const id = `WH-EV-${String(n).padStart(2, "0")}`;
  return {
    id,
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: `2026-08-${String(n + 1).padStart(2, "0")}T01:00:00.000Z`,
    headers: { "paypal-transmission-id": id },
    rawBody: JSON.stringify({
      id: `EVT-${n}`,
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource_type: "capture",
      resource: {
        id: `CAP-${n}`,
        supplementary_data: { related_ids: { order_id: `ORD-${n}` } },
      },
    }),
    forwarded: true,
    attempts: [],
    verification: "paypal-emulator-signed",
    origin: "local",
    processed: true,
  };
}

function subscriber(n: number): Subscriber {
  return {
    id: `I-SUB-${n}`,
    planId: n % 2 === 0 ? "P-EVEN" : "P-ODD",
    planName: "Pro",
    email: `buyer${n}@example.com`,
    status: n === 0 ? "CANCELLED" : "ACTIVE",
    nextBillingDate: "2026-09-01",
    price: { amount: 29, currency: "USD" },
    createdAt: `2026-08-${String(n + 1).padStart(2, "0")}T02:00:00.000Z`,
  };
}

// One repeat buyer, the case the customer profile has to survive: more
// history than it lists, all of it older than the rows above so the
// Overview's "newest five" are unaffected.
const REPEAT_EMAIL = "repeat.buyer@example.com";
const REPEAT_PAYMENTS = 6;
const REPEAT_SUBSCRIPTIONS = 3;
/** Smaller than either count, so both reads are genuinely truncated. */
const REPEAT_LIMIT = 2;

function repeatPayment(n: number): PaymentTransaction {
  const id = `TXN-REPEAT-${String(n).padStart(2, "0")}`;
  return {
    kind: "transaction",
    id,
    transactionId: id,
    status: "COMPLETED",
    amount: 5,
    currency: "USD",
    customer: REPEAT_EMAIL,
    createdAt: `2026-07-${String(n + 1).padStart(2, "0")}T00:00:00.000Z`,
  };
}

// CANCELLED: a lapsed subscription still has to be listed and counted, and
// leaving them out of the ACTIVE tallies keeps the per-plan case above exact.
function repeatSubscriber(n: number): Subscriber {
  return {
    id: `I-REPEAT-${n}`,
    planId: "P-REPEAT",
    planName: "Repeat",
    email: REPEAT_EMAIL,
    status: "CANCELLED",
    nextBillingDate: "—",
    price: { amount: 9, currency: "USD" },
    createdAt: `2026-07-${String(n + 10).padStart(2, "0")}T02:00:00.000Z`,
  };
}

beforeAll(async () => {
  // Imported here, not at the top, so PAYPAL_EMULATOR_DATA_DIR is set before lib/db
  // first reads it. Belt and braces since #285: lib/db resolves the data
  // directory per use, so a static import would find the temp dir too.
  const store = await import("@/lib/sync-store");
  const events = await import("@/lib/webhook-store");

  await store.replacePayments(
    [
      ...Array.from({ length: ROWS }, (_, n) => payment(n)),
      ...Array.from({ length: REPEAT_PAYMENTS }, (_, n) => repeatPayment(n)),
    ],
    "reporting",
    ["reporting"],
  );
  await store.setSyncMeta("transactions", ROWS);
  for (let n = 0; n < ROWS; n += 1) {
    await events.addEvent(event(n));
    await store.upsertSubscriber(subscriber(n));
  }
  for (let n = 0; n < REPEAT_SUBSCRIPTIONS; n += 1) {
    await store.upsertSubscriber(repeatSubscriber(n));
  }
  await store.setSyncMeta("webhook_events", ROWS);
});

/** Statements matching a table, recorded since the last reset. */
function queriesAgainst(table: string): { sql: string; args: unknown }[] {
  return executed.filter(
    (q) => q.sql.includes(`FROM ${table}`) && q.sql.startsWith("SELECT"),
  );
}

describe("Overview reads only the rows it shows", () => {
  it("caps the payment read in SQL rather than slicing a full table", async () => {
    const { listPayments } = await import("@/lib/paypal");
    executed = [];
    const rows = await listPayments(5);

    expect(rows).toHaveLength(5);
    // Newest first — the five it shows are the five most recent.
    expect(at(rows, 0).id).toBe("TXN-11");

    const reads = queriesAgainst("synced_transactions");
    expect(reads).toHaveLength(1);
    expect(at(reads, 0).sql).toContain("LIMIT ?");
    expect(at(reads, 0).args).toEqual([5]);
    // The whole point: the archive column is never on a list read.
    expect(at(reads, 0).sql).not.toContain("SELECT *");
    expect(at(reads, 0).sql).not.toMatch(/\braw\b/);
  });

  it("caps the event read and never selects a body or headers", async () => {
    const { listWebhookEvents } = await import("@/lib/paypal");
    executed = [];
    const rows = await listWebhookEvents(5);

    expect(rows).toHaveLength(5);
    // The ids the feed matches on come back from their own columns, with no
    // body to parse.
    expect(at(rows, 0).resourceId).toBe("CAP-11");
    expect(at(rows, 0).resourceType).toBe("capture");
    expect(at(rows, 0).relatedOrderId).toBe("ORD-11");

    const reads = queriesAgainst("webhook_events");
    expect(reads).toHaveLength(1);
    expect(at(reads, 0).sql).toContain("LIMIT ?");
    expect(at(reads, 0).sql).not.toContain("SELECT *");
    expect(at(reads, 0).sql).not.toContain("raw_body");
    expect(at(reads, 0).sql).not.toContain("headers");
  });
});

describe("the activity feed reads at most its own limit", () => {
  it("bounds all three tables to ACTIVITY_LIMIT", async () => {
    const { getActivityItems, ACTIVITY_LIMIT } = await import("@/lib/activity");
    executed = [];
    const items = await getActivityItems();

    expect(items).toHaveLength(ACTIVITY_LIMIT);
    for (const table of [
      "synced_transactions",
      "webhook_events",
      "subscribers",
    ]) {
      // Every read of these tables on the feed path is bounded — including
      // the cheap emptiness probes, which is why this asserts over all of
      // them rather than expecting exactly one.
      const reads = queriesAgainst(table);
      expect(reads.length).toBeGreaterThan(0);
      for (const read of reads) expect(read.sql).toContain("LIMIT");
      expect(
        reads.some((read) =>
          String(read.args).includes(String(ACTIVITY_LIMIT)),
        ),
      ).toBe(true);
    }
  });
});

describe("per-plan subscriber counts come from SQL", () => {
  it("counts every subscriber without listing any", async () => {
    const store = await import("@/lib/sync-store");
    executed = [];
    const counts = await store.countActiveSubscribersByPlan();

    // 12 subscribers, one cancelled (n = 0, an even plan).
    expect(counts).toEqual({ "P-EVEN": 5, "P-ODD": 6 });
    const reads = queriesAgainst("subscribers");
    expect(reads).toHaveLength(1);
    expect(at(reads, 0).sql).toContain("GROUP BY plan_id");
    expect(at(reads, 0).sql).toContain("COUNT(*)");
  });
});

// The Subscriptions page used to list the newest 100 and stop, so row 101
// could not be opened from it at all (#530). It pages now, and every page is
// its own bounded read rather than a slice of a bigger one.
describe("the subscriptions page reads one page of subscribers", () => {
  /** 12 from the Overview set plus the repeat buyer's 3. */
  const STORED = ROWS + REPEAT_SUBSCRIPTIONS;
  const PAGE_SIZE = 5;

  it("reads a later page with LIMIT and OFFSET, and counts the rest", async () => {
    const { listSubscribersPage } = await import("@/lib/paypal");
    executed = [];
    const result = await listSubscribersPage(2, PAGE_SIZE);

    expect(result.total).toBe(STORED);
    expect(result.page).toBe(2);
    // Newest first, so page 2 of 5 is the sixth to tenth newest.
    expect(result.subscribers.map((s) => s.id)).toEqual([
      "I-SUB-6",
      "I-SUB-5",
      "I-SUB-4",
      "I-SUB-3",
      "I-SUB-2",
    ]);

    const reads = queriesAgainst("subscribers");
    // The count and the page, nothing else: the count already answers
    // whether any stored rows exist, so no separate probe runs first.
    expect(reads).toHaveLength(2);
    const listed = reads.filter((read) => read.sql.includes("ORDER BY"));
    expect(listed).toHaveLength(1);
    expect(at(listed, 0).sql).toContain("LIMIT ? OFFSET ?");
    expect(at(listed, 0).args).toEqual([PAGE_SIZE, PAGE_SIZE]);
    // The total is an aggregate, never the length of a bigger read.
    for (const read of reads) expect(read.sql).toMatch(/LIMIT|COUNT\(\*\)/);
  });

  it("clamps a page past the end to the last one instead of an empty read", async () => {
    const { listSubscribersPage } = await import("@/lib/paypal");
    executed = [];
    const result = await listSubscribersPage(99, PAGE_SIZE);

    expect(result.total).toBe(STORED);
    expect(result.page).toBe(3);
    expect(result.subscribers.map((s) => s.id)).toEqual([
      "I-SUB-1",
      "I-SUB-0",
      "I-REPEAT-2",
      "I-REPEAT-1",
      "I-REPEAT-0",
    ]);
    const listed = queriesAgainst("subscribers").filter((read) =>
      read.sql.includes("ORDER BY"),
    );
    expect(at(listed, 0).args).toEqual([PAGE_SIZE, 2 * PAGE_SIZE]);
  });
});

// The Invoices page listed the newest 100 and stopped, the same wall as
// Subscriptions (#531). Each page is its own LIMIT/OFFSET read, and the
// headline beside it is counted over the whole table, never over the page.
describe("the invoices page reads one page of invoices", () => {
  const INVOICES = 12;
  const PAGE_SIZE = 5;
  /** Row `n`, counted from the oldest; only the newest one is in EUR. */
  function invoice(n: number): Invoice {
    const at = `2026-08-${String(n + 1).padStart(2, "0")}T03:00:00.000Z`;
    return {
      id: `INV2-BOUND-${String(n).padStart(2, "0")}`,
      number: `INV-${String(n).padStart(4, "0")}`,
      status: "SENT",
      currency: n === INVOICES - 1 ? "EUR" : "USD",
      recipient: `buyer${n}@example.com`,
      items: [],
      amount: 10,
      paidAmount: 0,
      payments: [],
      invoiceDate: "2026-08-01",
      dueDate: "2026-08-31",
      createdAt: at,
      updatedAt: at,
    };
  }

  beforeAll(async () => {
    const store = await import("@/lib/invoice-store");
    for (let n = 0; n < INVOICES; n += 1) await store.insertInvoice(invoice(n));
  });

  it("reads a later page with LIMIT and OFFSET, and counts the whole table", async () => {
    const { getInvoicesPage } = await import("@/lib/invoice-store");
    executed = [];
    const result = await getInvoicesPage(2, PAGE_SIZE);

    expect(result.page).toBe(2);
    // Newest first, so page 2 of 5 is the sixth to tenth newest.
    expect(result.invoices.map((i) => i.id)).toEqual([
      "INV2-BOUND-06",
      "INV2-BOUND-05",
      "INV2-BOUND-04",
      "INV2-BOUND-03",
      "INV2-BOUND-02",
    ]);
    // The headline is the table's, not the page's: every invoice is unpaid,
    // and the zero currency is the newest invoice's even though none on this
    // page is in it. Outstanding is one figure per currency, largest first,
    // never 120 in either of them (#596).
    expect(result.total).toBe(INVOICES);
    expect(result.unpaid).toBe(INVOICES);
    expect(result.outstanding).toEqual([
      { currency: "USD", total: (INVOICES - 1) * 10 },
      { currency: "EUR", total: 10 },
    ]);
    expect(result.currency).toBe("EUR");

    const reads = queriesAgainst("invoices");
    expect(reads).toHaveLength(2);
    const listed = reads.filter((read) =>
      read.sql.includes("LIMIT ? OFFSET ?"),
    );
    expect(listed).toHaveLength(1);
    expect(at(listed, 0).args).toEqual([PAGE_SIZE, PAGE_SIZE]);
    // The total is an aggregate, never the length of a bigger read.
    for (const read of reads) expect(read.sql).toMatch(/LIMIT|COUNT\(\*\)/);
  });

  it("clamps a page past the end to the last one instead of an empty read", async () => {
    const { getInvoicesPage } = await import("@/lib/invoice-store");
    executed = [];
    const result = await getInvoicesPage(99, PAGE_SIZE);

    expect(result.page).toBe(3);
    expect(result.total).toBe(INVOICES);
    expect(result.invoices.map((i) => i.id)).toEqual([
      "INV2-BOUND-01",
      "INV2-BOUND-00",
    ]);
    const listed = queriesAgainst("invoices").filter((read) =>
      read.sql.includes("LIMIT ? OFFSET ?"),
    );
    expect(at(listed, 0).args).toEqual([PAGE_SIZE, 2 * PAGE_SIZE]);
  });

  // The emulator stamps a create with a millisecond clock, so two invoices
  // can share a created_at. Inserted A, B, C, the index alone yields them in
  // insertion order; only the id tie-break makes the pages C, B then A, each
  // row on exactly one page.
  it("breaks a created_at tie on the id so no row lands on two pages", async () => {
    const store = await import("@/lib/invoice-store");
    const tie = "2026-09-01T03:00:00.000Z";
    await store.clearInvoices();
    try {
      for (const [n, letter] of ["A", "B", "C"].entries()) {
        await store.insertInvoice({
          ...invoice(n),
          id: `INV2-TIE-${letter}`,
          createdAt: tie,
          updatedAt: tie,
        });
      }
      const first = await store.getInvoicesPage(1, 2);
      const second = await store.getInvoicesPage(2, 2);
      expect(first.invoices.map((i) => i.id)).toEqual([
        "INV2-TIE-C",
        "INV2-TIE-B",
      ]);
      expect(second.invoices.map((i) => i.id)).toEqual(["INV2-TIE-A"]);
    } finally {
      await store.clearInvoices();
      for (let n = 0; n < INVOICES; n += 1) {
        await store.insertInvoice(invoice(n));
      }
    }
  });

  // Invoicing v2 stores `detail.currency_code` as sent, and sandbox takes
  // "usd" (PR #259), so the balance is grouped case-blind. Settled and
  // cancelled invoices owe nothing, and a table that owes nothing names no
  // currency at all.
  it("owes per currency over the unsettled invoices only", async () => {
    const store = await import("@/lib/invoice-store");
    await store.clearInvoices();
    try {
      const rows: Array<Partial<Invoice>> = [
        { currency: "USD", amount: 100 },
        {
          currency: "usd",
          amount: 50,
          status: "PARTIALLY_PAID",
          paidAmount: 20,
        },
        { currency: "EUR", amount: 100 },
        { currency: "EUR", amount: 70, status: "PAID", paidAmount: 70 },
        { currency: "GBP", amount: 40, status: "CANCELLED" },
      ];
      for (const [n, row] of rows.entries()) {
        await store.insertInvoice({ ...invoice(n), ...row });
      }
      const owing = await store.countInvoices();
      expect(owing.total).toBe(rows.length);
      expect(owing.unpaid).toBe(3);
      expect(owing.outstanding).toEqual([
        { currency: "USD", total: 130 },
        { currency: "EUR", total: 100 },
      ]);
      // Newest is the cancelled GBP row: it labels nothing owed, here.
      expect(owing.currency).toBe("GBP");

      for (const id of [invoice(0).id, invoice(1).id, invoice(2).id]) {
        await store.setInvoiceStatus(id, "CANCELLED");
      }
      const settled = await store.countInvoices();
      expect(settled.unpaid).toBe(0);
      expect(settled.outstanding).toEqual([]);
    } finally {
      await store.clearInvoices();
      for (let n = 0; n < INVOICES; n += 1) {
        await store.insertInvoice(invoice(n));
      }
    }
  });
});

// The Payouts page listed the newest 100 batches and stopped, the same wall
// as Invoices (#532). Each page is its own LIMIT/OFFSET read with its items
// fetched for that page alone, and the headline is counted over every batch.
describe("the payouts page reads one page of batches", () => {
  const BATCHES = 12;
  const PAGE_SIZE = 5;
  const id = (n: number) => `PAYOUT-BOUND-${String(n).padStart(2, "0")}`;
  /**
   * Batch `n`, counted from the oldest. The oldest is the one still in
   * flight; only the newest is in EUR.
   */
  function batch(n: number): PayoutBatch {
    const at = `2026-08-${String(n + 1).padStart(2, "0")}T04:00:00.000Z`;
    const status = n === 0 ? "PENDING" : "SUCCESS";
    const currency = n === BATCHES - 1 ? "EUR" : "USD";
    return {
      id: id(n),
      status,
      senderBatchId: `bound-${n}`,
      amount: 10,
      currency,
      fees: 0,
      items: [
        {
          id: `${id(n)}-ITEM`,
          batchId: id(n),
          status,
          amount: 10,
          currency,
          receiver: `payee${n}@example.com`,
          recipientType: "EMAIL",
          senderItemId: `item-${n}`,
          createdAt: at,
          updatedAt: at,
        },
      ],
      createdAt: at,
      updatedAt: at,
    };
  }

  beforeAll(async () => {
    const store = await import("@/lib/payout-store");
    for (let n = 0; n < BATCHES; n += 1) {
      await store.insertPayoutBatch(batch(n));
    }
  });

  it("reads a later page with LIMIT and OFFSET, and counts every batch", async () => {
    const { getPayoutBatchesPage } = await import("@/lib/payout-store");
    executed = [];
    const result = await getPayoutBatchesPage(2, PAGE_SIZE);

    expect(result.page).toBe(2);
    // Newest first, so page 2 of 5 is the sixth to tenth newest, each with
    // its own items.
    const page2 = [6, 5, 4, 3, 2].map(id);
    expect(result.batches.map((b) => b.id)).toEqual(page2);
    expect(result.batches.map((b) => b.items.length)).toEqual([1, 1, 1, 1, 1]);
    // The headline is every batch's, not the page's: the one in flight is on
    // page 3, and the currency is the newest batch's although none on this
    // page is in it. Paid out is per currency, never USD and EUR added
    // together (#608).
    expect(result.total).toBe(BATCHES);
    expect(result.pending).toBe(1);
    expect(result.paidOut).toEqual([
      { currency: "USD", total: (BATCHES - 2) * 10 },
      { currency: "EUR", total: 10 },
    ]);
    expect(result.currency).toBe("EUR");

    const reads = queriesAgainst("payout_batches");
    expect(reads).toHaveLength(2);
    const listed = reads.filter((read) =>
      read.sql.includes("LIMIT ? OFFSET ?"),
    );
    expect(listed).toHaveLength(1);
    expect(at(listed, 0).args).toEqual([PAGE_SIZE, PAGE_SIZE]);
    // The total is an aggregate, never the length of a bigger read.
    for (const read of reads) expect(read.sql).toMatch(/LIMIT|COUNT\(\*\)/);
    // Items are read for the listed batches only, in one statement, beside
    // the paid-out aggregate.
    const items = queriesAgainst("payout_items").filter((read) =>
      read.sql.includes("WHERE batch_id IN"),
    );
    expect(items).toHaveLength(1);
    expect(at(items, 0).args).toEqual(page2);
  });

  it("clamps a page past the end to the last one instead of an empty read", async () => {
    const { getPayoutBatchesPage } = await import("@/lib/payout-store");
    executed = [];
    const result = await getPayoutBatchesPage(99, PAGE_SIZE);

    expect(result.page).toBe(3);
    expect(result.total).toBe(BATCHES);
    expect(result.batches.map((b) => b.id)).toEqual([id(1), id(0)]);
    const listed = queriesAgainst("payout_batches").filter((read) =>
      read.sql.includes("LIMIT ? OFFSET ?"),
    );
    expect(at(listed, 0).args).toEqual([PAGE_SIZE, 2 * PAGE_SIZE]);
  });

  it("serves page 1 of an empty table rather than page 0", async () => {
    const store = await import("@/lib/payout-store");
    await store.clearPayouts();
    try {
      const result = await store.getPayoutBatchesPage(4, PAGE_SIZE);
      expect(result.page).toBe(1);
      expect(result.total).toBe(0);
      expect(result.batches).toEqual([]);
      expect(result.currency).toBe("USD");
      expect(result.paidOut).toEqual([]);
    } finally {
      for (let n = 0; n < BATCHES; n += 1) {
        await store.insertPayoutBatch(batch(n));
      }
    }
  });

  // A paid-out SUM across currencies is a number in none of them: a USD and
  // a EUR item read as one figure labelled with the newest batch's currency
  // (#608). Each currency keeps its own total, and only SUCCESS items count.
  it("totals paid-out money per currency and never adds two currencies", async () => {
    const store = await import("@/lib/payout-store");
    function paid(
      batchId: string,
      currency: string,
      createdAt: string,
      items: [PayoutItemStatus, number][],
    ): PayoutBatch {
      return {
        id: batchId,
        status: "SUCCESS",
        senderBatchId: batchId,
        amount: items.reduce((sum, [, amount]) => sum + amount, 0),
        currency,
        fees: 0,
        items: items.map(([status, amount], index) => ({
          id: `${batchId}-ITEM-${index}`,
          batchId,
          status,
          amount,
          currency,
          receiver: `payee${index}@example.com`,
          recipientType: "EMAIL",
          senderItemId: `${batchId}-${index}`,
          createdAt,
          updatedAt: createdAt,
        })),
        createdAt,
        updatedAt: createdAt,
      };
    }

    await store.clearPayouts();
    try {
      // One currency: the headline reads exactly as it did. 0.1 + 0.2 is the
      // REAL sum that drifts off the cent; failed and unclaimed money was
      // never paid out.
      await store.insertPayoutBatch(
        paid("PAYOUT-CUR-USD", "USD", "2026-09-01T04:00:00.000Z", [
          ["SUCCESS", 0.1],
          ["SUCCESS", 0.2],
          ["FAILED", 50],
          ["UNCLAIMED", 7],
        ]),
      );
      const single = await store.countPayouts();
      expect(single.paidOut).toEqual([{ currency: "USD", total: 0.3 }]);
      expect(fmtCurrencyList(single.paidOut, single.currency)).toBe("$0.30");

      // A second currency, newest: each keeps its own total, largest first.
      await store.insertPayoutBatch(
        paid("PAYOUT-CUR-EUR", "EUR", "2026-09-02T04:00:00.000Z", [
          ["SUCCESS", 10],
          ["RETURNED", 5],
        ]),
      );
      const both = await store.countPayouts();
      expect(both.currency).toBe("EUR");
      expect(both.paidOut).toEqual([
        { currency: "EUR", total: 10 },
        { currency: "USD", total: 0.3 },
      ]);
      expect(fmtCurrencyList(both.paidOut, both.currency)).toBe(
        "€10.00 + $0.30",
      );
    } finally {
      await store.clearPayouts();
      for (let n = 0; n < BATCHES; n += 1) {
        await store.insertPayoutBatch(batch(n));
      }
    }
  });

  // Same contract as the invoices read: batches created in one millisecond
  // share a created_at, and the id decides their order across pages.
  it("breaks a created_at tie on the id so no batch lands on two pages", async () => {
    const store = await import("@/lib/payout-store");
    const tie = "2026-09-01T04:00:00.000Z";
    await store.clearPayouts();
    try {
      for (const [n, letter] of ["A", "B", "C"].entries()) {
        const tied = batch(n);
        const tiedId = `PAYOUT-TIE-${letter}`;
        await store.insertPayoutBatch({
          ...tied,
          id: tiedId,
          items: tied.items.map((item) => ({
            ...item,
            id: `${tiedId}-ITEM`,
            batchId: tiedId,
          })),
          createdAt: tie,
          updatedAt: tie,
        });
      }
      const first = await store.getPayoutBatchesPage(1, 2);
      const second = await store.getPayoutBatchesPage(2, 2);
      expect(first.batches.map((b) => b.id)).toEqual([
        "PAYOUT-TIE-C",
        "PAYOUT-TIE-B",
      ]);
      expect(second.batches.map((b) => b.id)).toEqual(["PAYOUT-TIE-A"]);
    } finally {
      await store.clearPayouts();
      for (let n = 0; n < BATCHES; n += 1) {
        await store.insertPayoutBatch(batch(n));
      }
    }
  });
});

describe("a customer's own history is bounded", () => {
  it("caps both of the profile's list reads", async () => {
    const store = await import("@/lib/sync-store");
    executed = [];
    await store.getCustomerRecords(REPEAT_EMAIL, REPEAT_LIMIT);

    // Enumerated per table rather than per query: a new list read on this
    // path fails here unless it carries the cap too.
    for (const table of ["synced_transactions", "subscribers"]) {
      const reads = queriesAgainst(table);
      expect(reads.length).toBeGreaterThan(0);
      for (const read of reads) {
        // An aggregate answers with one row whatever the table holds; a read
        // that returns ROWS has to name a limit.
        if (read.sql.includes("COUNT(")) continue;
        expect(read.sql).toContain("LIMIT ?");
        expect(read.args).toEqual([REPEAT_EMAIL, REPEAT_LIMIT]);
      }
    }
  });

  it("lists the cap but counts the whole history", async () => {
    const store = await import("@/lib/sync-store");
    const records = await store.getCustomerRecords(REPEAT_EMAIL, REPEAT_LIMIT);

    expect(records.payments).toHaveLength(REPEAT_LIMIT);
    // Newest first, so the cap keeps the most recent rows.
    expect(at(records.payments, 0).id).toBe("TXN-REPEAT-05");
    expect(records.subscribers).toHaveLength(REPEAT_LIMIT);
    expect(at(records.subscribers, 0).id).toBe("I-REPEAT-2");

    // Every figure the profile shows spans all six payments, not the two it
    // listed — 6 × $5, and a "first seen" the capped list does not contain.
    expect(records.totals).toEqual({
      payments: REPEAT_PAYMENTS,
      completedPayments: REPEAT_PAYMENTS,
      subscriptions: REPEAT_SUBSCRIPTIONS,
      activeSubscriptions: 0,
    });
    expect(records.spend).toEqual([
      { currency: "USD", total: 30, completed: REPEAT_PAYMENTS },
    ]);
    expect(records.firstSeen).toBe("2026-07-01T00:00:00.000Z");
  });

  it("bounds the subscription read to the profile's cap by default", async () => {
    const store = await import("@/lib/sync-store");
    executed = [];
    const result = await store.getSubscribersByEmail(REPEAT_EMAIL);

    expect(result.total).toBe(REPEAT_SUBSCRIPTIONS);
    expect(result.active).toBe(0);
    const lists = queriesAgainst("subscribers").filter(
      (read) => !read.sql.includes("COUNT("),
    );
    expect(lists).toHaveLength(1);
    expect(at(lists, 0).sql).toContain("LIMIT ?");
    expect(at(lists, 0).args).toEqual([
      REPEAT_EMAIL,
      store.CUSTOMER_HISTORY_LIMIT,
    ]);
  });
});

// The Disputes page listed the 100 most recently updated and stopped, with a
// footer counting rows it gave no way to reach (#533). Each page is its own
// LIMIT/OFFSET read, and the headline beside it is counted over the whole
// table, never over the page.
describe("the disputes page reads one page of disputes", () => {
  const DISPUTES = 12;
  const PAGE_SIZE = 5;
  const id = (n: number) => `PP-D-BOUND-${String(n).padStart(2, "0")}`;
  /** Dispute `n`, counted from the least recently updated; the oldest is open. */
  function dispute(n: number): Dispute {
    const at = `2026-08-${String(n + 1).padStart(2, "0")}T05:00:00.000Z`;
    const open = n === 0;
    return {
      id: id(n),
      transactionId: `CAP-BOUND-${n}`,
      orderId: `ORD-BOUND-${n}`,
      reason: "OTHER",
      status: open ? "WAITING_FOR_SELLER_RESPONSE" : "RESOLVED",
      lifeCycleStage: "INQUIRY",
      ...(open ? {} : { outcome: "RESOLVED_SELLER_FAVOUR" as const }),
      amount: 10,
      currency: "USD",
      customer: `buyer${n}@example.com`,
      createdAt: at,
      updatedAt: at,
    };
  }

  async function seed(): Promise<void> {
    const store = await import("@/lib/dispute-store");
    await store.clearDisputes();
    for (let n = 0; n < DISPUTES; n += 1) {
      await store.insertDispute(dispute(n));
    }
  }

  beforeAll(seed);

  it("reads a later page with LIMIT and OFFSET, and counts the whole table", async () => {
    const { getDisputesPage } = await import("@/lib/dispute-store");
    executed = [];
    const result = await getDisputesPage(2, PAGE_SIZE);

    expect(result.page).toBe(2);
    // Most recently updated first, so page 2 of 5 is the sixth to tenth.
    expect(result.disputes.map((d) => d.id)).toEqual([6, 5, 4, 3, 2].map(id));
    // The headline is the table's, not the page's: the one open dispute is
    // on page 3.
    expect(result.total).toBe(DISPUTES);
    expect(result.open).toBe(1);

    const reads = queriesAgainst("disputes");
    expect(reads).toHaveLength(2);
    const listed = reads.filter((read) =>
      read.sql.includes("LIMIT ? OFFSET ?"),
    );
    expect(listed).toHaveLength(1);
    expect(at(listed, 0).args).toEqual([PAGE_SIZE, PAGE_SIZE]);
    // The total is an aggregate, never the length of a bigger read.
    for (const read of reads) expect(read.sql).toMatch(/LIMIT|COUNT\(\*\)/);
  });

  it("clamps a page past the end to the last one instead of an empty read", async () => {
    const { getDisputesPage } = await import("@/lib/dispute-store");
    executed = [];
    const result = await getDisputesPage(99, PAGE_SIZE);

    expect(result.page).toBe(3);
    expect(result.total).toBe(DISPUTES);
    expect(result.disputes.map((d) => d.id)).toEqual([id(1), id(0)]);
    const listed = queriesAgainst("disputes").filter((read) =>
      read.sql.includes("LIMIT ? OFFSET ?"),
    );
    expect(at(listed, 0).args).toEqual([PAGE_SIZE, 2 * PAGE_SIZE]);
  });

  it("serves page 1 of an empty table rather than page 0", async () => {
    const store = await import("@/lib/dispute-store");
    await store.clearDisputes();
    try {
      const result = await store.getDisputesPage(4, PAGE_SIZE);
      expect(result.page).toBe(1);
      expect(result).toMatchObject({ total: 0, open: 0, disputes: [] });
    } finally {
      await seed();
    }
  });

  // Acting on a dispute stamps updated_at with a millisecond clock, so two
  // can share one. Inserted A, B, C, the index alone yields them in insertion
  // order; only the id tie-break makes the pages C, B then A, each row on
  // exactly one page.
  it("breaks an updated_at tie on the id so no row lands on two pages", async () => {
    const store = await import("@/lib/dispute-store");
    const tie = "2026-09-01T05:00:00.000Z";
    await store.clearDisputes();
    try {
      for (const [n, letter] of ["A", "B", "C"].entries()) {
        await store.insertDispute({
          ...dispute(n),
          id: `PP-D-TIE-${letter}`,
          createdAt: tie,
          updatedAt: tie,
        });
      }
      const first = await store.getDisputesPage(1, 2);
      const second = await store.getDisputesPage(2, 2);
      expect(first.disputes.map((d) => d.id)).toEqual([
        "PP-D-TIE-C",
        "PP-D-TIE-B",
      ]);
      expect(second.disputes.map((d) => d.id)).toEqual(["PP-D-TIE-A"]);
    } finally {
      await seed();
    }
  });
});
