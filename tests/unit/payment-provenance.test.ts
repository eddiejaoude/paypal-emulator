/**
 * Provenance on a payment row: what a transactions sync owns, what it must
 * leave alone, and what counts as money.
 *
 * The bug this pins (#324): `replacePayments` used to run an unscoped
 * `DELETE FROM synced_transactions`, so a payment Studio had observed before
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
import type { Order, PaymentTransaction } from "@/types";
import { SAMPLE_ORDERS } from "@/lib/sample-ids";

tempDataDir("payment-provenance", {
  environment: "offline",
  credentials: false,
});

let store: typeof SyncStoreModule;

// The harness sets STUDIO_DATA_DIR before the store may resolve a file, so
// this import is genuinely load-order dependent.
beforeAll(async () => {
  store = await import("@/lib/sync-store");
});

beforeEach(async () => {
  await store.resetAllStudioData();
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
    await store.replacePayments([reportingRow({ id: "TXN-UNRELATED" })]);

    expect(await store.getPaymentById(ORDER_ID)).toMatchObject({
      id: ORDER_ID,
      source: "proxy",
    });
  });

  it("keeps an order fetched after an approval return", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "orders_api");
    await store.replacePayments([reportingRow({ id: "TXN-UNRELATED" })]);

    expect(await store.getPaymentById(ORDER_ID)).toMatchObject({
      source: "orders_api",
    });
  });

  it("replaces the rows PayPal reported", async () => {
    await store.replacePayments([reportingRow({ id: "TXN-OLD" })]);
    await store.replacePayments([reportingRow({ id: "TXN-NEW" })]);

    expect(await store.getPaymentById("TXN-OLD")).toBeNull();
    expect(await store.getPaymentById("TXN-NEW")).not.toBeNull();
  });

  it("counts a dropped reporting row as removed, and a superseded observation as not", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "proxy");
    await store.replacePayments([reportingRow({ id: "TXN-WINDOWED" })]);

    // A narrower window: the reporting row is gone, the observation is not.
    const narrowed = await store.replacePayments([
      reportingRow({
        id: "TXN-PUBLISHED",
        paypalReferenceId: ORDER_ID,
        paypalReferenceType: "ODR",
      }),
    ]);

    expect(narrowed.removed).toBe(1);
  });
});

describe("supersede: the published row replaces the observation", () => {
  it("removes the observed order the reporting row is the record of", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "proxy");
    await store.replacePayments([
      reportingRow({
        id: "TXN-PUBLISHED",
        paypalReferenceId: ORDER_ID,
        paypalReferenceType: "ODR",
      }),
    ]);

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

    await store.replacePayments([
      reportingRow({
        id: "TXN-PUBLISHED",
        paypalReferenceId: ORDER_ID,
        paypalReferenceType: "ODR",
      }),
    ]);

    // Same payment, so the same moment Studio first saw it. Without this the
    // Activity badge re-announces it hours later as something new.
    expect(await firstSeenAt("TXN-PUBLISHED")).toBe(before);
  });

  it("supersedes nothing when the reference names something other than an order", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "proxy");
    await store.replacePayments([
      reportingRow({
        id: "TXN-SUB",
        paypalReferenceId: ORDER_ID,
        paypalReferenceType: "SUB",
      }),
    ]);

    expect(await store.getPaymentById(ORDER_ID)).not.toBeNull();
  });

  it("supersedes nothing when PayPal sent no reference at all", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "proxy");
    await store.replacePayments([reportingRow({ id: "TXN-BARE" })]);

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
    await store.replacePayments([
      reportingRow({ id: "TXN-PUBLISHED", amount: 42, status: "COMPLETED" }),
    ]);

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

describe("the reseed's clean slate", () => {
  it("clears every row, whoever wrote it", async () => {
    await store.insertPayment(order({ id: ORDER_ID }), "proxy");
    await store.insertPayment(order({ id: "ORD-EMU" }), "emulator");
    await store.replacePayments([reportingRow({ id: "TXN-1" })]);

    await store.clearPayments();

    expect(await store.getPaymentsPage(10, 0)).toEqual([]);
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
