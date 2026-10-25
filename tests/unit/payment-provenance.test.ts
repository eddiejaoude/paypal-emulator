/**
 * Provenance on a payment row: what a transactions sync owns, what it must
 * leave alone, and what counts as money.
 *
 * The bug this pins (#324): `replacePayments` used to run an unscoped
 * `DELETE FROM synced_transactions`, so a payment PayPal Emulator had observed before
 * PayPal published it was destroyed by the next sync. Transaction Search
 * takes up to three hours, so the replacement row did not exist yet and the
 * developer watched a payment they had just made disappear.
 *
 * The rule this pins (#325): an observation is listed but never counted. It
 * carries no PayPal fee and the reporting row for the same payment lands
 * later, so counting both is a doubled gross figure, which is the one kind
 * of wrong number nobody notices.
 *
 * Real SQLite in a temp dir. The guarantees are about SQL, so they are
 * asserted through the store rather than against a mock.
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as SyncStoreModule from "@/lib/sync-store";
import { PAYMENT_SOURCES } from "@/types";
import type { Order, PaymentTransaction } from "@/types";
import { SAMPLE_ORDERS } from "@/lib/sample-ids";

tempDataDir("payment-provenance", {
  environment: "offline",
  credentials: false,
});

let store: typeof SyncStoreModule;

// The harness sets PAYPAL_EMULATOR_DATA_DIR before the store may resolve a file, so
// this import is genuinely load-order dependent.
beforeAll(async () => {
  store = await import("@/lib/sync-store");
});

beforeEach(async () => {
  await store.resetAllPayPalEmulatorData();
});

const ORDER_ID = SAMPLE_ORDERS.readyToCapture;

function order(partial: Partial<Order> & Pick<Order, "id">): Order {
  return {
    kind: "order",
    status: "COMPLETED",
    amount: 42,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-03-01T10:00:00.000Z",
    intent: "CAPTURE",
    ...partial,
  };
}

function reportingRow(
  partial: Partial<PaymentTransaction> & Pick<PaymentTransaction, "id">,
): PaymentTransaction {
  return {
    kind: "transaction",
    transactionId: partial.id,
    status: "COMPLETED",
    amount: 42,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-03-01T10:00:00.000Z",
    ...partial,
  };
}

describe("what a transactions sync owns", () => {
  it("keeps a payment observed through the proxy", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "proxy");
    await store.replacePayments(
      [reportingRow({ id: "TXN-UNRELATED" })],
      "reporting",
      ["reporting"],
    );

    expect(await store.getPaymentById(ORDER_ID)).toMatchObject({
      id: ORDER_ID,
      source: "proxy",
    });
  });

  it("keeps an order fetched after an approval return", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "orders_api");
    await store.replacePayments(
      [reportingRow({ id: "TXN-UNRELATED" })],
      "reporting",
      ["reporting"],
    );

    expect(await store.getPaymentById(ORDER_ID)).toMatchObject({
      source: "orders_api",
    });
  });

  it("replaces the rows PayPal reported", async () => {
    await store.replacePayments(
      [reportingRow({ id: "TXN-OLD" })],
      "reporting",
      ["reporting"],
    );
    await store.replacePayments(
      [reportingRow({ id: "TXN-NEW" })],
      "reporting",
      ["reporting"],
    );

    expect(await store.getPaymentById("TXN-OLD")).toBeNull();
    expect(await store.getPaymentById("TXN-NEW")).not.toBeNull();
  });

  it("counts a dropped reporting row as removed, and a superseded observation as not", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "proxy");
    await store.replacePayments(
      [reportingRow({ id: "TXN-WINDOWED" })],
      "reporting",
      ["reporting"],
    );

    // A narrower window: the reporting row is gone, the observation is not.
    const narrowed = await store.replacePayments(
      [
        reportingRow({
          id: "TXN-PUBLISHED",
          paypalReferenceId: ORDER_ID,
          paypalReferenceType: "ODR",
        }),
      ],
      "reporting",
      ["reporting"],
    );

    expect(narrowed.removed).toBe(1);
  });
});

describe("supersede: the published row replaces the observation", () => {
  it("removes the observed order the reporting row is the record of", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "proxy");
    await store.replacePayments(
      [
        reportingRow({
          id: "TXN-PUBLISHED",
          paypalReferenceId: ORDER_ID,
          paypalReferenceType: "ODR",
        }),
      ],
      "reporting",
      ["reporting"],
    );

    expect(await store.getPaymentById(ORDER_ID)).toBeNull();
    expect(await store.getPaymentById("TXN-PUBLISHED")).toMatchObject({
      source: "reporting",
    });
  });

  it("carries the observation's ingest time onto its replacement", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "proxy");
    const observed = await store.getPaymentsPage(10, 0);
    expect(observed).toHaveLength(1);

    const before = await firstSeenAt(ORDER_ID);
    expect(before).not.toBeNull();

    await store.replacePayments(
      [
        reportingRow({
          id: "TXN-PUBLISHED",
          paypalReferenceId: ORDER_ID,
          paypalReferenceType: "ODR",
        }),
      ],
      "reporting",
      ["reporting"],
    );

    // Same payment, so the same moment PayPal Emulator first saw it. Without this the
    // Activity badge re-announces it hours later as something new.
    expect(await firstSeenAt("TXN-PUBLISHED")).toBe(before);
  });

  it("supersedes nothing when the reference names something other than an order", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "proxy");
    await store.replacePayments(
      [
        reportingRow({
          id: "TXN-SUB",
          paypalReferenceId: ORDER_ID,
          paypalReferenceType: "SUB",
        }),
      ],
      "reporting",
      ["reporting"],
    );

    expect(await store.getPaymentById(ORDER_ID)).not.toBeNull();
  });

  it("supersedes nothing when PayPal sent no reference at all", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "proxy");
    await store.replacePayments(
      [reportingRow({ id: "TXN-BARE" })],
      "reporting",
      ["reporting"],
    );

    expect(await store.getPaymentById(ORDER_ID)).not.toBeNull();
  });
});

describe("what the Overview counts", () => {
  it("ignores a payment PayPal has not reported", async () => {
    await store.insertPayment(
      order({ id: ORDER_ID, amount: 42, status: "COMPLETED" }),
      "proxy",
    );

    const { revenue, completedPayments } = await store.getPaymentAggregates();
    expect(revenue).toEqual([]);
    expect(completedPayments).toBe(0);
  });

  it("counts the emulator's own order, because offline it is the ledger", async () => {
    await store.insertPayment(
      order({ id: "ORD-EMU", amount: 10, status: "COMPLETED" }),
      "emulator",
    );

    const { revenue, completedPayments } = await store.getPaymentAggregates();
    expect(revenue).toMatchObject([{ currency: "USD", gross: 10 }]);
    expect(completedPayments).toBe(1);
  });

  it("counts the same payment once while both rows are stored", async () => {
    // The window between the developer's capture and PayPal publishing it,
    // if the reporting row arrives without the reference that supersedes.
    await store.insertPayment(
      order({ id: ORDER_ID, amount: 42, status: "COMPLETED" }),
      "proxy",
    );
    await store.replacePayments(
      [reportingRow({ id: "TXN-PUBLISHED", amount: 42, status: "COMPLETED" })],
      "reporting",
      ["reporting"],
    );

    const { revenue, completedPayments } = await store.getPaymentAggregates();
    expect(revenue).toMatchObject([{ currency: "USD", gross: 42 }]);
    expect(completedPayments).toBe(1);
  });

  it("still lists the row it does not count", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "proxy");

    const page = await store.getPaymentsPage(10, 0);
    expect(page.map((p) => p.id)).toEqual([ORDER_ID]);
  });
});

describe("what the currency filter offers", () => {
  it("offers a currency only an observation is denominated in", async () => {
    await store.insertPayment(
      order({ id: ORDER_ID, amount: 42, currency: "EUR" }),
      "proxy",
    );
    await store.replacePayments(
      [reportingRow({ id: "TXN-USD", amount: 10, currency: "USD" })],
      "reporting",
      ["reporting"],
    );

    // The Payments page fed its dropdown from the revenue aggregate, which
    // is money and so leaves the observation out: the page listed a EUR row
    // and offered no way to filter down to it.
    expect(await store.getPaymentCurrencies()).toEqual(["EUR", "USD"]);

    const { revenue } = await store.getPaymentAggregates();
    expect(revenue.map((entry) => entry.currency)).toEqual(["USD"]);
  });
});

describe("what a customer's spend counts", () => {
  // The Overview was scoped first and these two queries were not, so a
  // proxied payment showed up in one customer's spend and in the Customers
  // list while the Overview refused it, and a reporting row that arrived
  // with no reference counted the same payment twice on both.
  it("leaves an observation out of one customer's totals", async () => {
    await store.insertPayment(
      order({ id: ORDER_ID, amount: 42, status: "COMPLETED" }),
      "proxy",
    );

    const records = await store.getCustomerRecords("buyer@example.com");
    expect(records.spend).toEqual([]);
    expect(records.totals.completedPayments).toBe(0);
    // Listed, though: the row is the developer's evidence it happened.
    expect(records.payments.map((p) => p.id)).toEqual([ORDER_ID]);
  });

  it("leaves an observation out of the Customers list", async () => {
    await store.insertPayment(
      order({ id: ORDER_ID, amount: 42, status: "COMPLETED" }),
      "proxy",
    );

    const [summary] = await store.getCustomerSummariesPage(10, 0);
    expect(summary?.spend).toEqual([]);
    expect(summary?.completedPaymentCount).toBe(0);
    expect(summary?.paymentCount).toBe(1);
  });

  it("counts the same payment once on every surface while both rows exist", async () => {
    await store.insertPayment(
      order({ id: ORDER_ID, amount: 42, status: "COMPLETED" }),
      "proxy",
    );
    await store.replacePayments(
      [reportingRow({ id: "TXN-PUBLISHED", amount: 42, status: "COMPLETED" })],
      "reporting",
      ["reporting"],
    );

    const { revenue } = await store.getPaymentAggregates();
    const records = await store.getCustomerRecords("buyer@example.com");
    const [summary] = await store.getCustomerSummariesPage(10, 0);

    expect(revenue).toMatchObject([{ currency: "USD", gross: 42 }]);
    expect(records.spend).toMatchObject([{ currency: "USD", total: 42 }]);
    expect(summary?.spend).toMatchObject([{ currency: "USD", total: 42 }]);
  });
});

describe("the reseed", () => {
  it("clears every row, whoever wrote it", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "proxy");
    await store.insertPayment(order({ id: "ORD-EMU" }), "emulator");
    await store.replacePayments([reportingRow({ id: "TXN-1" })], "reporting", [
      "reporting",
    ]);

    await store.replacePayments([], "emulator", PAYMENT_SOURCES);

    expect(await store.getPaymentsPage(10, 0)).toEqual([]);
  });

  it("keeps the ingest time of a row it lays down again", async () => {
    // Clearing the table in a separate call before this one emptied the map
    // that carries first_seen_at, so every sample row was stamped as
    // ingested now and the Activity badge announced two dozen new items on
    // every "Reload samples".
    const sample = order({ id: "ORD-SAMPLE" });
    await store.replacePayments([sample], "emulator", PAYMENT_SOURCES);
    const before = await firstSeenAt("ORD-SAMPLE");
    expect(before).not.toBeNull();

    await store.replacePayments([sample], "emulator", PAYMENT_SOURCES);

    expect(await firstSeenAt("ORD-SAMPLE")).toBe(before);
  });
});

describe("forgetting an observation PayPal will never report", () => {
  // The case (#339): an abandoned checkout, or an order observed while
  // another sandbox profile was selected. No reporting row can ever name
  // either, so nothing supersedes them and the only delete that reached
  // them was resetAllPayPalEmulatorData, which empties the whole environment.
  it("removes a proxied order and leaves the reported rows alone", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "proxy");
    await store.replacePayments([reportingRow({ id: "TXN-1" })], "reporting", [
      "reporting",
    ]);

    expect(await store.forgetObservedPayment(ORDER_ID)).toBe(true);

    const page = await store.getPaymentsPage(10, 0);
    expect(page.map((p) => p.id)).toEqual(["TXN-1"]);
  });

  it("removes an order fetched after an approval return", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "orders_api");

    expect(await store.forgetObservedPayment(ORDER_ID)).toBe(true);
    expect(await store.getPaymentsPage(10, 0)).toEqual([]);
  });

  it("refuses a row PayPal reported, however it is called", async () => {
    // The statement's own scope, not the caller's discipline: the sync owns
    // a reporting row and replaces it wholesale, and this delete must not be
    // a second way to lose one.
    await store.replacePayments([reportingRow({ id: "TXN-1" })], "reporting", [
      "reporting",
    ]);

    expect(await store.forgetObservedPayment("TXN-1")).toBe(false);
    expect((await store.getPaymentsPage(10, 0)).map((p) => p.id)).toEqual([
      "TXN-1",
    ]);
  });

  it("refuses the emulator's own row, which offline IS the ledger", async () => {
    await store.insertPayment(order({ id: "ORD-EMU" }), "emulator");

    expect(await store.forgetObservedPayment("ORD-EMU")).toBe(false);
    expect((await store.getPaymentsPage(10, 0)).map((p) => p.id)).toEqual([
      "ORD-EMU",
    ]);
  });

  it("reports false for an id that matches nothing", async () => {
    expect(await store.forgetObservedPayment("ORD-NEVER-EXISTED")).toBe(false);
  });

  it("cannot move a money figure, because the row was never in one", async () => {
    await store.insertPayment(
      order({ id: ORDER_ID, amount: 42, status: "COMPLETED" }),
      "proxy",
    );
    await store.replacePayments(
      [reportingRow({ id: "TXN-1", amount: 10, status: "COMPLETED" })],
      "reporting",
      ["reporting"],
    );
    const before = await store.getPaymentAggregates();

    await store.forgetObservedPayment(ORDER_ID);

    expect(await store.getPaymentAggregates()).toEqual(before);
    const records = await store.getCustomerRecords("buyer@example.com");
    expect(records.spend).toMatchObject([{ currency: "USD", total: 10 }]);
  });
});

/** The ingest stamp, which no read surfaces, so it is read in SQL. */
async function firstSeenAt(rowKey: string): Promise<string | null> {
  const { getDb } = await import("@/lib/db");
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT first_seen_at FROM synced_transactions WHERE row_key = ?`,
    args: [rowKey],
  });
  const value = result.rows[0]?.first_seen_at;
  return value == null ? null : String(value);
}

describe("a payment PayPal confirmed in a capture event (#334)", () => {
  it("is listed but counted nowhere: not gross, refunds, fees, completed or customer totals", async () => {
    await store.insertPayment(
      order({ id: ORDER_ID, amount: 42, status: "COMPLETED", fee: -1.52 }),
      "webhook",
    );

    const { revenue, completedPayments } = await store.getPaymentAggregates();
    expect(revenue).toEqual([]);
    expect(completedPayments).toBe(0);
    const records = await store.getCustomerRecords("buyer@example.com");
    expect(records.spend).toEqual([]);
    expect(records.totals.completedPayments).toBe(0);
    const [summary] = await store.getCustomerSummariesPage(10, 0);
    expect(summary?.spend).toEqual([]);
    expect(summary?.completedPaymentCount).toBe(0);
    expect((await store.getPaymentsPage(10, 0)).map((p) => p.id)).toEqual([
      ORDER_ID,
    ]);
  });

  it("is replaced by the reporting row naming its order with ODR, which inherits its ingest time", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "webhook");
    const before = await firstSeenAt(ORDER_ID);

    await store.replacePayments(
      [
        reportingRow({
          id: "TXN-PUBLISHED",
          paypalReferenceId: ORDER_ID,
          paypalReferenceType: "ODR",
        }),
      ],
      "reporting",
      ["reporting"],
    );

    expect(await store.getPaymentById(ORDER_ID)).toBeNull();
    expect(await firstSeenAt("TXN-PUBLISHED")).toBe(before);
  });

  it("boundary: stays when the reporting row names no order", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "webhook");

    await store.replacePayments(
      [reportingRow({ id: "TXN-BARE" })],
      "reporting",
      ["reporting"],
    );

    expect(await store.getPaymentById(ORDER_ID)).toMatchObject({
      source: "webhook",
    });
  });
});

describe("provenance only moves up (#334)", () => {
  // The rule is in the upsert, so it holds whichever writer comes second.
  it.each([
    ["proxy", "webhook", "webhook"],
    ["orders_api", "webhook", "webhook"],
    ["webhook", "proxy", "webhook"],
    ["webhook", "orders_api", "webhook"],
    ["proxy", "orders_api", "orders_api"],
    ["emulator", "webhook", "emulator"],
    ["webhook", "emulator", "emulator"],
  ] as const)("%s then %s leaves %s", async (first, second, expected) => {
    await store.insertPayment(
      order({ id: ORDER_ID, status: "APPROVED" }),
      first,
    );
    await store.insertPayment(
      order({ id: ORDER_ID, status: "COMPLETED" }),
      second,
    );

    const row = await store.getPaymentById(ORDER_ID);
    expect(row?.source).toBe(expected);
    // Only the provenance is protected: the later answer's fields land.
    expect(row?.status).toBe("COMPLETED");
  });

  it("keeps the first ingest time through every rewrite", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "proxy");
    const before = await firstSeenAt(ORDER_ID);

    await store.insertPayment(order({ id: ORDER_ID }), "webhook");
    await store.insertPayment(order({ id: ORDER_ID }), "proxy");

    expect(await firstSeenAt(ORDER_ID)).toBe(before);
  });
});
