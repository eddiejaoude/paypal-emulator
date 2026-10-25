/**
 * Transaction Search row identity — the bugs this guards against.
 *
 * 1. transaction_id as the primary key. PayPal's Transaction Search
 *    reference states outright: "A transaction ID is not unique in the
 *    reporting system. The response can list two transactions with the same
 *    ID." Each row is classified by its own `transaction_event_code`. PayPal Emulator
 *    used to key on transaction_id anyway, so any two rows sharing one
 *    silently replaced each other — reporting data vanished and totals were
 *    wrong.
 *
 * 2. A key built on mutable fields. `transaction_updated_date` is documented
 *    as "the date and time when the transaction was last changed". Feeding it
 *    into the key would re-key a row every time its status advanced, giving
 *    it a new URL and, under a replace-everything sync, the appearance of a
 *    different record.
 *
 * What must hold:
 *   - the key is a pure function of the row's IMMUTABLE reporting fields
 *   - status / amount / fee / payer / updated date cannot move a row
 *   - a pending row that later reports successful keeps its key and its URL,
 *     and leaves exactly one row in storage carrying the new facts
 *   - rows sharing a transaction_id both persist, addressable independently
 *   - replaying a response is idempotent
 *   - a pre-row-key database upgrades without losing or re-keying a row
 *
 * ON THE FIXTURES: the rows below are SYNTHETIC. A transaction_id shared by
 * two reporting rows is a case PayPal documents ("The response can list two
 * transactions with the same ID. One transaction can be balance affecting
 * while the other is non-balance affecting."); the particular event-code
 * pairs here are illustrative, not a claim about which codes co-occur. Event
 * codes are used only as documented labels (T0006 "Express Checkout payment",
 * T0107 "Payment fee", T1107 "Payment refund" — developer.paypal.com/reports/
 * reference/t-codes/).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { SAMPLE_TRANSACTIONS } from "@/lib/sample-ids";
import { createClient } from "@libsql/client";
import { join } from "node:path";
import {
  sandboxDbFile,
  tempDataDir,
  TEST_PROFILE_ID,
} from "../support/temp-data-dir";
import type { DbEnv } from "@/lib/state-store";
import { transactionRowKey, withRowKey, withRowKeys } from "@/lib/payment-key";
import type { PaymentTransaction } from "@/types";
import { at } from "../support/at";

const dir = tempDataDir("txn-identity");
const SANDBOX_DB = join(dir, sandboxDbFile(TEST_PROFILE_ID));

// Sandbox data lives in ONE PROFILE'S file now, so the explicit routing these
// tests do has to name the profile it is writing as.
const SANDBOX_ENV: DbEnv = { sandbox: TEST_PROFILE_ID };

// Imported here, not at the top, so the env var above is set before lib/db
// first reads it. Belt and braces since #285: it resolves the dir per use.
const storePromise = import("@/lib/sync-store");
const dbPromise = import("@/lib/db");

/**
 * Two synthetic rows PayPal reported under one transaction_id, differing in
 * their event code. Neither is a duplicate of the other and neither may be
 * dropped.
 */
const PAID = withRowKey({
  kind: "transaction",
  transactionId: "8XY44556ZZ7788990",
  eventCode: "T0006",
  status: "COMPLETED",
  amount: 120,
  currency: "USD",
  fee: -4.08,
  customer: "shared.id@example.com",
  customerName: "Shared Id",
  createdAt: "2026-08-01T10:00:00Z",
  updatedAt: "2026-08-01T10:00:00Z",
});

const FEE = withRowKey({
  kind: "transaction",
  transactionId: "8XY44556ZZ7788990",
  eventCode: "T0107",
  status: "COMPLETED",
  amount: -4.08,
  currency: "USD",
  customer: "shared.id@example.com",
  customerName: "Shared Id",
  createdAt: "2026-08-01T10:00:00Z",
  updatedAt: "2026-08-01T10:00:00Z",
});

/** A third, unrelated row, so counts prove more than "the pair survived". */
const OTHER = withRowKey({
  kind: "transaction",
  transactionId: "1AA00000BB1111111",
  eventCode: "T0006",
  status: "COMPLETED",
  amount: 30,
  currency: "USD",
  customer: "someone.else@example.com",
  createdAt: "2026-08-03T10:00:00Z",
});

const DATASET: PaymentTransaction[] = [PAID, FEE, OTHER];

describe("row key derivation", () => {
  it("is deterministic — the same identity always yields the same key", () => {
    const identity = {
      transactionId: "8XY44556ZZ7788990",
      eventCode: "T0006",
      initiationDate: "2026-08-01T10:00:00Z",
    };
    expect(transactionRowKey(identity)).toBe(
      transactionRowKey({ ...identity }),
    );
    // And it is the key withRowKey() stamped onto the fixture, so a caller can
    // recompute a row's key from PayPal's immutable fields alone.
    expect(transactionRowKey(identity)).toBe(PAID.id);
  });

  it("separates rows on each immutable discriminator", () => {
    const base = {
      transactionId: "8XY44556ZZ7788990",
      eventCode: "T0006",
      initiationDate: "2026-08-01T10:00:00Z",
      referenceType: "ODR",
      referenceId: SAMPLE_TRANSACTIONS.referencedOrder,
    };
    const variants = [
      { ...base, transactionId: "9ZZ44556ZZ7788990" },
      { ...base, eventCode: "T0107" },
      { ...base, initiationDate: "2026-08-02T10:00:00Z" },
      { ...base, referenceType: "TXN" },
      { ...base, referenceId: "9AB190127TN364715T" },
    ];
    const keys = new Set([
      transactionRowKey(base),
      ...variants.map((v) => transactionRowKey(v)),
    ]);
    expect(keys.size).toBe(variants.length + 1);
  });

  it("ignores every field PayPal can restate", () => {
    // PayPal documents transaction_updated_date as "when the transaction was
    // last changed", and status/amount/fee/payer all move with settlement. If
    // any of them fed the key, an update would file the row as a NEW one.
    const settled = withRowKey({
      ...PAID,
      status: "PENDING",
      amount: 999,
      fee: undefined,
      customer: "renamed@example.com",
      customerName: "Renamed",
      updatedAt: "2027-01-01T00:00:00Z",
    });
    expect(settled.id).toBe(PAID.id);
  });

  it("is visibly not a PayPal id, and safe in a URL", () => {
    expect(PAID.id).not.toBe(PAID.transactionId);
    expect(PAID.id).toContain(PAID.transactionId);
    expect(PAID.id).toContain("T0006");
    expect(encodeURIComponent(PAID.id)).toBe(PAID.id);
  });
});

describe("withRowKeys reconciliation", () => {
  /** One identity, two rows — nothing immutable tells them apart. */
  const twins: Omit<PaymentTransaction, "id">[] = [
    {
      kind: "transaction",
      transactionId: "3TW00000IN0000001",
      eventCode: "T0006",
      status: "COMPLETED",
      amount: 10,
      currency: "USD",
      customer: "twin@example.com",
      createdAt: "2026-08-05T09:00:00Z",
    },
    {
      kind: "transaction",
      transactionId: "3TW00000IN0000001",
      eventCode: "T0006",
      status: "COMPLETED",
      amount: 25, // the only difference PayPal reported
      currency: "USD",
      customer: "twin@example.com",
      createdAt: "2026-08-05T09:00:00Z",
    },
  ];

  it("numbers rows that share an identity instead of merging them", () => {
    const keyed = withRowKeys(twins);
    expect(keyed).toHaveLength(2);
    expect(at(keyed, 1).id).toBe(`${at(keyed, 0).id}~2`);
    expect(keyed.map((r) => r.amount)).toEqual([10, 25]);
  });

  it("leaves a lone row's key free of an occurrence suffix", () => {
    // The common case must not depend on its neighbours: keying the row alone
    // and keying it inside a batch have to agree.
    expect(at(withRowKeys([at(twins, 0)]), 0).id).toBe(
      withRowKey(at(twins, 0)).id,
    );
    expect(at(withRowKeys([at(twins, 0)]), 0).id).not.toMatch(/~\d+$/);
  });

  it("drops exact repeats — a paging overlap adds no row", () => {
    // Transaction Search paging can return the same row on two pages when the
    // account's data shifts mid-fetch. A row identical in every reported
    // field carries no fact the first copy did not.
    const keyed = withRowKeys([at(twins, 0), at(twins, 1), at(twins, 0)]);
    expect(keyed).toHaveLength(2);
  });

  it("is pure — the same response always keys the same way", () => {
    expect(withRowKeys(twins)).toEqual(withRowKeys(twins));
  });
});

describe("a row whose status advances between syncs", () => {
  // The regression this whole design exists for: sync 1 sees the row pending
  // at updated-date A, sync 2 sees the same row successful at updated-date B.
  const PENDING = withRowKey({
    kind: "transaction",
    transactionId: "7LC00000CYCLE0001",
    eventCode: "T0006",
    status: "PENDING",
    amount: 75,
    currency: "USD",
    customer: "lifecycle@example.com",
    createdAt: "2026-08-06T08:00:00Z",
    updatedAt: "2026-08-06T08:00:00Z",
  });
  const SETTLED = withRowKey({
    ...PENDING,
    status: "COMPLETED",
    // PayPal fills the fee in on settlement and restates the updated date.
    fee: -2.55,
    customerName: "Life Cycle",
    updatedAt: "2026-08-07T11:30:00Z",
  });

  beforeAll(async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;
    await withDbEnv(SANDBOX_ENV, () =>
      store.replacePayments([PENDING], "reporting", ["reporting"]),
    );
  });

  it("keeps the same PayPal Emulator row key across the update", () => {
    expect(SETTLED.id).toBe(PENDING.id);
  });

  it("leaves exactly one row, carrying the new facts", async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;

    const rows = await withDbEnv(SANDBOX_ENV, async () => {
      await store.replacePayments([SETTLED], "reporting", ["reporting"]);
      return store.getSyncedPayments();
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: PENDING.id,
      status: "COMPLETED",
      fee: -2.55,
      customerName: "Life Cycle",
      updatedAt: "2026-08-07T11:30:00Z",
    });
  });

  it("keeps the URL a developer bookmarked before the update working", async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;

    // The row key IS the /dashboard/payments/<id> segment, so resolving it is
    // exactly what the detail page does.
    const found = await withDbEnv(SANDBOX_ENV, () =>
      store.getPaymentById(PENDING.id),
    );
    expect(found).toMatchObject({ id: PENDING.id, status: "COMPLETED" });
  });

  it("re-syncing the settled row again changes nothing", async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;

    const [before, after] = await withDbEnv(SANDBOX_ENV, async () => {
      const first = await store.getSyncedPayments();
      await store.replacePayments([SETTLED], "reporting", ["reporting"]);
      return [first, await store.getSyncedPayments()];
    });
    expect(after).toEqual(before);
  });
});

describe("two valid rows with the same transaction id", () => {
  beforeAll(async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;
    await withDbEnv(SANDBOX_ENV, () =>
      store.replacePayments(DATASET, "reporting", ["reporting"]),
    );
  });

  it("persists both instead of one overwriting the other", async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;

    const rows = await withDbEnv(SANDBOX_ENV, () => store.getSyncedPayments());
    expect(rows).toHaveLength(3);

    const shared = rows.filter(
      (r) => r.kind === "transaction" && r.transactionId === PAID.transactionId,
    );
    expect(shared).toHaveLength(2);
    // Both are intact — not two copies of whichever was written last.
    expect(shared.map((r) => r.amount).sort((a, b) => a - b)).toEqual([
      -4.08, 120,
    ]);
    expect(new Set(shared.map((r) => r.id)).size).toBe(2);
  });

  it("reads each row back by its own row key", async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;

    const [paid, fee] = await withDbEnv(SANDBOX_ENV, () =>
      Promise.all([
        store.getPaymentById(PAID.id),
        store.getPaymentById(FEE.id),
      ]),
    );
    expect(paid).toMatchObject({
      transactionId: "8XY44556ZZ7788990",
      eventCode: "T0006",
      amount: 120,
    });
    expect(fee).toMatchObject({
      transactionId: "8XY44556ZZ7788990",
      eventCode: "T0107",
      amount: -4.08,
    });
  });

  it("refuses to guess when asked for the shared transaction id", async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;

    const [ambiguous, count, unique] = await withDbEnv(SANDBOX_ENV, () =>
      Promise.all([
        // Two rows answer to this id, so no single row is "the" match —
        // returning one arbitrarily would show the wrong record.
        store.getPaymentById(PAID.transactionId),
        store.countPaymentsByTransactionId(PAID.transactionId),
        // An id covering exactly one row still resolves, which is what keeps
        // pre-row-key links working.
        store.getPaymentById(OTHER.transactionId),
      ]),
    );
    expect(ambiguous).toBeNull();
    expect(count).toBe(2);
    expect(unique).toMatchObject({ id: OTHER.id, amount: 30 });
  });

  it("finds both rows when searching PayPal's transaction id", async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;

    const [page, total] = await withDbEnv(SANDBOX_ENV, () =>
      Promise.all([
        store.getPaymentsPage(50, 0, { q: PAID.transactionId }),
        store.countPayments({ q: PAID.transactionId }),
      ]),
    );
    expect(total).toBe(2);
    expect(page.map((r) => r.id).sort()).toEqual([PAID.id, FEE.id].sort());
  });

  it("counts both rows against the customer", async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;

    const records = await withDbEnv(SANDBOX_ENV, () =>
      store.getCustomerRecords("shared.id@example.com"),
    );
    expect(records.payments).toHaveLength(2);
    expect(new Set(records.payments.map((p) => p.id)).size).toBe(2);
  });

  it("pages deterministically when rows share a timestamp", async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;

    // Three rows, one timestamp: created_at alone cannot order them, so
    // without a tiebreaker paging could repeat one row and skip another.
    const sameInstant = withRowKeys(
      ["T0006", "T0107", "T1107"].map((eventCode) => ({
        kind: "transaction" as const,
        transactionId: "5SAME0000TIME0001",
        eventCode,
        status: "COMPLETED" as const,
        amount: 10,
        currency: "USD",
        customer: "same.instant@example.com",
        createdAt: "2026-08-09T12:00:00Z",
      })),
    );
    const seen = await withDbEnv(SANDBOX_ENV, async () => {
      await store.replacePayments(sameInstant, "reporting", ["reporting"]);
      const first = await store.getPaymentsPage(2, 0);
      const second = await store.getPaymentsPage(2, 2);
      return [...first, ...second].map((r) => r.id);
    });
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);

    // Restore the dataset the other cases share.
    await withDbEnv(SANDBOX_ENV, () =>
      store.replacePayments(DATASET, "reporting", ["reporting"]),
    );
  });
});

describe("repeated syncs", () => {
  it("is idempotent — the same dataset twice leaves the same rows", async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;

    const before = await withDbEnv(SANDBOX_ENV, () =>
      store.getSyncedPayments(),
    );
    await withDbEnv(SANDBOX_ENV, () =>
      store.replacePayments(DATASET, "reporting", ["reporting"]),
    );
    await withDbEnv(SANDBOX_ENV, () =>
      store.replacePayments(DATASET, "reporting", ["reporting"]),
    );
    const after = await withDbEnv(SANDBOX_ENV, () => store.getSyncedPayments());

    expect(after).toHaveLength(3);
    expect(after).toEqual(before);
  });

  it("does not grow when a response repeats a row", async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;

    // withRowKeys() is what a real sync goes through; an exact repeat from a
    // paging overlap is reconciled away before storage sees it.
    const withOverlap = withRowKeys([...DATASET, PAID, FEE]);
    const rows = await withDbEnv(SANDBOX_ENV, async () => {
      await store.replacePayments(withOverlap, "reporting", ["reporting"]);
      return store.getSyncedPayments();
    });
    expect(rows).toHaveLength(3);
  });

  it("updates a row in place when only its status changed", async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;

    const settled: PaymentTransaction = { ...OTHER, status: "REFUNDED" };
    const rows = await withDbEnv(SANDBOX_ENV, async () => {
      await store.replacePayments([PAID, FEE, settled], "reporting", [
        "reporting",
      ]);
      return store.getSyncedPayments();
    });
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.id === OTHER.id)?.status).toBe("REFUNDED");

    await withDbEnv(SANDBOX_ENV, () =>
      store.replacePayments(DATASET, "reporting", ["reporting"]),
    );
  });
});

describe("upgrading a post-split, pre-row-key database", () => {
  // The offline file, which nothing above has opened: the upgrade has to be
  // observed on a database whose schema no other case in this file created.
  const LEGACY_DB = join(dir, "offline.db");

  beforeAll(async () => {
    // The shape PayPal Emulator shipped between the Order/PaymentTransaction split and
    // the row-key change: `kind` present, `intent` nullable, but `id` (i.e.
    // PayPal's transaction_id) still the primary key.
    const legacy = createClient({ url: `file:${LEGACY_DB}` });
    await legacy.batch(
      [
        `CREATE TABLE synced_transactions (
          id                       TEXT PRIMARY KEY,
          kind                     TEXT NOT NULL DEFAULT 'transaction',
          status                   TEXT NOT NULL,
          amount                   REAL NOT NULL,
          currency                 TEXT NOT NULL,
          fee                      REAL,
          paypal_reference_id      TEXT,
          paypal_reference_id_type TEXT,
          refunded_amount          REAL NOT NULL DEFAULT 0,
          customer                 TEXT NOT NULL DEFAULT '',
          customer_name            TEXT NOT NULL DEFAULT '',
          created_at               TEXT NOT NULL,
          intent                   TEXT,
          raw                      TEXT NOT NULL DEFAULT '{}'
        )`,
        `INSERT INTO synced_transactions
           (id, kind, status, amount, currency, fee, paypal_reference_id,
            paypal_reference_id_type, customer, created_at, intent, raw)
         VALUES ('4PP11223QQ4455667', 'transaction', 'COMPLETED', 88.50, 'USD',
                 -3.02, '${SAMPLE_TRANSACTIONS.referencedOrder}', 'ODR',
                 'legacy@example.com',
                 '2026-07-01T08:00:00Z', NULL, '{}')`,
        `INSERT INTO synced_transactions
           (id, kind, status, amount, currency, customer, created_at, intent, raw)
         VALUES ('ORD-LEGACY1', 'order', 'AUTHORIZED', 40.00, 'USD',
                 'legacy@example.com', '2026-07-02T08:00:00Z', 'AUTHORIZE', '{}')`,
      ],
      "write",
    );
    legacy.close();
  });

  it("adds the identity columns without losing or re-keying a row", async () => {
    const { getDbForEnv } = await dbPromise;
    const db = await getDbForEnv("offline");

    const res = await db.execute(
      `SELECT row_key, transaction_id, kind, event_code, updated_at, status,
              amount, fee, paypal_reference_id, paypal_reference_id_type, intent
       FROM synced_transactions ORDER BY row_key`,
    );
    expect(res.rows).toHaveLength(2);

    const reporting = at(res.rows, 0);
    const order = at(res.rows, 1);
    expect(reporting).toMatchObject({
      // The old primary key survives AS the row key, so saved links resolve.
      row_key: "4PP11223QQ4455667",
      transaction_id: "4PP11223QQ4455667",
      kind: "transaction",
      status: "COMPLETED",
      amount: 88.5,
      fee: -3.02,
      paypal_reference_id: SAMPLE_TRANSACTIONS.referencedOrder,
      paypal_reference_id_type: "ODR",
      intent: null,
    });
    // Nothing is invented for fields the old file never held.
    expect(reporting.event_code).toBeNull();
    expect(reporting.updated_at).toBeNull();

    expect(order).toMatchObject({
      row_key: "ORD-LEGACY1",
      kind: "order",
      intent: "AUTHORIZE",
    });
    expect(order.transaction_id).toBeNull();
  });

  it("stores rows sharing a transaction id once the file is synced", async () => {
    const store = await storePromise;
    const { withDbEnv } = await dbPromise;

    const rows = await withDbEnv("offline", async () => {
      await store.replacePayments([PAID, FEE], "reporting", ["reporting"]);
      return store.getSyncedPayments();
    });
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
  });

  it("is idempotent — re-running ensureSchema changes nothing", async () => {
    const { getDbForEnv, ensureSchema } = await dbPromise;
    const db = await getDbForEnv("offline");

    const before = await db.execute(
      `SELECT row_key, transaction_id FROM synced_transactions ORDER BY row_key`,
    );
    await ensureSchema(db);
    await ensureSchema(db);
    const after = await db.execute(
      `SELECT row_key, transaction_id FROM synced_transactions ORDER BY row_key`,
    );
    expect(after.rows).toEqual(before.rows);
  });
});

describe("the sandbox database file", () => {
  it("is the one these tests wrote to", async () => {
    // Guards the fixture itself: a mis-set PAYPAL_EMULATOR_DATA_DIR would make every
    // assertion above pass against a database nobody upgraded.
    const { existsSync } = await import("node:fs");
    expect(existsSync(SANDBOX_DB)).toBe(true);
  });
});
