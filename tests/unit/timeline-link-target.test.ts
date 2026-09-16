/**
 * Which record a timeline link opens, when one id string is two records.
 *
 * The bug this pins (#384): the API Requests page linked to
 * `/dashboard/payments/<the PayPal id>`, and that route resolves through
 * `getPaymentById`, which answers on `row_key` first. So an id string that is
 * BOTH an Orders v2 order id and a reporting row's `transaction_id` — which
 * PayPal never promises cannot happen, and which Studio keeps apart
 * everywhere else — opened the ORDER from a link the `?kind=transaction` view
 * had just emitted.
 *
 * What must hold:
 *   - a `transaction` link opens the reporting row, an `order` link the
 *     order, on the same id string
 *   - a pair that answers to no single stored row is absent from the answer,
 *     so the surface offers no link at all rather than one that lies
 *   - the samples stand in before a sync, exactly as every other payment
 *     read here does, so a link is offered only where its destination
 *     resolves
 *
 * Its own data directory: the fixture writes a row keyed on an id another
 * file's fixture also uses, and `row_key` is a primary key.
 *
 * ON THE FIXTURE: the ids are SYNTHETIC, and deliberately not the
 * `SAMPLE_TRANSACTIONS.completed` string the issue measured the collision
 * with: that one IS a sample id, so the sample set resolves it and a
 * "nothing is stored under this id" case written on it would pass for the
 * wrong reason.
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { InArgs, InStatement } from "@libsql/client";
import { tempDataDir } from "../support/temp-data-dir";
import { withRowKey } from "@/lib/payment-key";
import {
  resourceRefKey,
  type PaymentRecordKind,
} from "@/lib/request-correlation";
import { SAMPLE_ORDERS, SAMPLE_TRANSACTIONS } from "@/lib/sample-ids";
import type { Order, StoredPayment } from "@/types";
import type * as DbModule from "@/lib/db";
import type * as PayPalModule from "@/lib/paypal";
import type * as SyncStoreModule from "@/lib/sync-store";

tempDataDir("timeline-link-target", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let paypal: typeof PayPalModule;
let store: typeof SyncStoreModule;
let dbModule: typeof DbModule;

// Deferred, as every database test here defers: the data dir has to be in
// place before the module graph reaches lib/db.
beforeAll(async () => {
  [paypal, store, dbModule] = await Promise.all([
    import("@/lib/paypal"),
    import("@/lib/sync-store"),
    import("@/lib/db"),
  ]);
});

beforeEach(async () => {
  await store.resetAllStudioData();
});

/** The one id string PayPal used for an order AND reported as a transaction. */
const SHARED = "8QQ55443PP2211009";

const ORDER: Order = {
  kind: "order",
  id: SHARED,
  status: "COMPLETED",
  amount: 31,
  currency: "USD",
  customer: "collision@example.com",
  createdAt: "2026-09-01T10:00:00.000Z",
  intent: "CAPTURE",
};

/** The reporting row for a different payment that PayPal reported under it. */
const REPORTED = withRowKey({
  kind: "transaction",
  transactionId: SHARED,
  eventCode: "T0006",
  status: "COMPLETED",
  amount: 64,
  currency: "USD",
  fee: -2.16,
  customer: "reported@example.com",
  createdAt: "2026-09-02T09:00:00.000Z",
});

/** An order whose id PayPal has reported no transaction under. */
const ORDER_ONLY: Order = {
  ...ORDER,
  id: "4KK11223LL4455667",
  amount: 12,
  createdAt: "2026-09-03T10:00:00.000Z",
};

/**
 * Every record stored, and the sync marked as done so the readers answer
 * from the store rather than from the sample set.
 */
async function seedCollision(): Promise<void> {
  await store.insertPayment(ORDER, "emulator");
  await store.insertPayment(ORDER_ONLY, "emulator");
  await store.insertPayment(REPORTED, "reporting");
  await store.setSyncMeta("transactions", 3);
}

/**
 * The record a resolved link opens: the row key is the
 * `/dashboard/payments/<id>` segment, so reading it back the way the detail
 * page does is what the link's promise amounts to.
 */
async function opened(
  links: Record<string, string>,
  kind: PaymentRecordKind,
  id: string,
): Promise<StoredPayment | null> {
  const rowKey = links[resourceRefKey(kind, id)];
  return rowKey === undefined ? null : paypal.getPayment(rowKey);
}

describe("an id that is both an order id and a reported transaction id", () => {
  beforeEach(seedCollision);

  it("opens the reporting row for a transaction link and the order for an order link", async () => {
    const links = await paypal.resolveTimelineRowKeys([
      { id: SHARED, kind: "transaction" },
      { id: SHARED, kind: "order" },
    ]);

    await expect(opened(links, "transaction", SHARED)).resolves.toMatchObject({
      kind: "transaction",
      transactionId: SHARED,
      amount: 64,
    });
    await expect(opened(links, "order", SHARED)).resolves.toMatchObject({
      kind: "order",
      id: SHARED,
      amount: 31,
    });
  });

  it("carries the row key rather than the PayPal id on the transaction link", async () => {
    // The shape of the old bug: the href was the id itself, and row_key wins
    // in getPaymentById, so that link resolved to the order.
    const links = await paypal.resolveTimelineRowKeys([
      { id: SHARED, kind: "transaction" },
    ]);

    expect(links[resourceRefKey("transaction", SHARED)]).toBe(REPORTED.id);
    expect(REPORTED.id).not.toBe(SHARED);
    await expect(store.getPaymentById(SHARED)).resolves.toMatchObject({
      kind: "order",
    });
  });

  it("resolves each pair independently in one batch", async () => {
    // The Correlation panel asks about every id every listed call named, so
    // the answer has to keep the pairs apart rather than the ids.
    const links = await paypal.resolveTimelineRowKeys([
      { id: SHARED, kind: "order" },
      { id: SHARED, kind: "transaction" },
      { id: "9ZZ00000YY0000000", kind: "order" },
    ]);

    expect(Object.keys(links).sort()).toEqual([
      resourceRefKey("order", SHARED),
      resourceRefKey("transaction", SHARED),
    ]);
  });
});

describe("an id that answers to no single record of its kind", () => {
  it("offers no link where the id names a record of the other kind only", async () => {
    await seedCollision();

    const links = await paypal.resolveTimelineRowKeys([
      // Stored as an order, and PayPal has reported no transaction under it.
      { id: ORDER_ONLY.id, kind: "transaction" },
      // A reporting row's row key, which is not an order id.
      { id: REPORTED.id, kind: "order" },
    ]);

    expect(links).toEqual({});
  });

  it("offers no link where nothing is stored under the id at all", async () => {
    await store.setSyncMeta("transactions", 0);

    expect(
      await paypal.resolveTimelineRowKeys([
        { id: SHARED, kind: "order" },
        { id: SHARED, kind: "transaction" },
      ]),
    ).toEqual({});
  });

  it("offers no link where one transaction id covers several reporting rows", async () => {
    // PayPal documents this: "The response can list two transactions with the
    // same ID", each with its own event code. Neither row is the record the
    // id means, so picking one would show the wrong payment.
    const payment = withRowKey({
      kind: "transaction" as const,
      transactionId: SHARED,
      eventCode: "T0006",
      status: "COMPLETED" as const,
      amount: 64,
      currency: "USD",
      customer: "reported@example.com",
      createdAt: "2026-09-02T09:00:00.000Z",
    });
    const fee = withRowKey({
      ...payment,
      eventCode: "T0107",
      amount: -2.16,
    });
    await store.insertPayment(payment, "reporting");
    await store.insertPayment(fee, "reporting");
    await store.setSyncMeta("transactions", 2);

    expect(
      await paypal.resolveTimelineRowKeys([
        { id: SHARED, kind: "transaction" },
      ]),
    ).toEqual({});
    // Each row is still addressable by its own key, which is what the
    // Payments list offers instead of a link that guesses.
    await expect(store.getPaymentById(payment.id)).resolves.toMatchObject({
      amount: 64,
    });
    await expect(store.getPaymentById(fee.id)).resolves.toMatchObject({
      amount: -2.16,
    });
  });

  it("answers an empty list without reading anything", async () => {
    // The panel asks about every id a page's calls named, so a `?requestId=`
    // view and a page with no payment ids on it both arrive here with
    // nothing: the answer is empty by construction, and it must not cost
    // the sample-fallback probe to say so (review of #384).
    const reads: string[] = [];
    const db = await dbModule.getDb();
    const execute = db.execute.bind(db);
    db.execute = (stmtOrSql: InStatement | string, args?: InArgs) => {
      reads.push(typeof stmtOrSql === "string" ? stmtOrSql : stmtOrSql.sql);
      return typeof stmtOrSql === "string" && args !== undefined
        ? execute(stmtOrSql, args)
        : execute(stmtOrSql);
    };
    try {
      expect(await paypal.resolveTimelineRowKeys([])).toEqual({});
      expect(reads).toEqual([]);
    } finally {
      db.execute = execute;
    }
  });
});

describe("before a transactions sync, where the samples stand in", () => {
  it("resolves a sample order and a sample reported transaction", async () => {
    const links = await paypal.resolveTimelineRowKeys([
      { id: SAMPLE_ORDERS.chenCaptured, kind: "order" },
      { id: SAMPLE_TRANSACTIONS.completed, kind: "transaction" },
    ]);

    await expect(
      opened(links, "order", SAMPLE_ORDERS.chenCaptured),
    ).resolves.toMatchObject({ kind: "order", id: SAMPLE_ORDERS.chenCaptured });
    await expect(
      opened(links, "transaction", SAMPLE_TRANSACTIONS.completed),
    ).resolves.toMatchObject({
      kind: "transaction",
      transactionId: SAMPLE_TRANSACTIONS.completed,
    });
  });

  it("offers no link for an id no sample carries", async () => {
    expect(
      await paypal.resolveTimelineRowKeys([
        { id: SHARED, kind: "order" },
        { id: SHARED, kind: "transaction" },
      ]),
    ).toEqual({});
  });
});
