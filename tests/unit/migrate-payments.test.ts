/**
 * Migration test for the oldest shape PayPal Emulator still upgrades: the pre-split,
 * pre-row-key synced_transactions table.
 *
 * That table stored every row as an order — `intent` was NOT NULL DEFAULT
 * 'CAPTURE', so every synced Transaction Search row carried an intent PayPal
 * never reported, and an ODR reference was flattened into a bare
 * `paypal_order_id` — and it keyed rows on `id`, PayPal's transaction_id.
 *
 * What must hold after the upgrade:
 *   - no row is lost or altered in amount/status/customer
 *   - reporting rows come back with kind='transaction' and intent NULL
 *   - emulator orders keep kind='order' and their genuine intent
 *   - a stored ODR order id is preserved as the reference id + type pair
 *   - every row keeps its old id AS its row_key, so saved URLs still resolve
 *   - a reporting row's transaction_id is recovered from that same old id
 *
 * The row-key change from the OTHER direction — a table that already has
 * `kind` — is covered in transaction-identity.test.ts.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  SAMPLE_EMAILS,
  SAMPLE_ORDERS,
  SAMPLE_TRANSACTIONS,
} from "@/lib/sample-ids";
import { createClient } from "@libsql/client";
import { join } from "node:path";
import { tempDataDir } from "../support/temp-data-dir";
import { at } from "../support/at";

const dir = tempDataDir("payments-migrate");
const OFFLINE_DB = join(dir, "offline.db");

// Build a pre-refactor offline.db by hand, before lib/db loads, so the real
// ensureSchema() has to upgrade it exactly as it would a developer's file.
beforeAll(async () => {
  const legacy = createClient({ url: `file:${OFFLINE_DB}` });
  await legacy.batch(
    [
      `CREATE TABLE synced_transactions (
        id              TEXT PRIMARY KEY,
        status          TEXT NOT NULL,
        amount          REAL NOT NULL,
        currency        TEXT NOT NULL,
        fee             REAL,
        paypal_order_id TEXT,
        refunded_amount REAL NOT NULL DEFAULT 0,
        customer        TEXT NOT NULL DEFAULT '',
        customer_name   TEXT NOT NULL DEFAULT '',
        created_at      TEXT NOT NULL,
        intent          TEXT NOT NULL DEFAULT 'CAPTURE',
        raw             TEXT NOT NULL DEFAULT '{}'
      )`,
      // A synced reporting row that PayPal tied to a real order (ODR). Its
      // raw archive is what the pre-split code wrote: PayPal Emulator's own mapped
      // object, invented "intent": "CAPTURE" included.
      `INSERT INTO synced_transactions
         (id, status, amount, currency, fee, paypal_order_id, customer, created_at, intent, raw)
       VALUES ('5TY05013RG002845M', 'COMPLETED', 149.99, 'USD', -4.65,
               '${SAMPLE_TRANSACTIONS.referencedOrder}', '${SAMPLE_EMAILS.chen}',
               '2026-06-14T14:23:01Z', 'CAPTURE',
               '{"id":"5TY05013RG002845M","status":"COMPLETED","amount":149.99,"currency":"USD","fee":-4.65,"paypalOrderId":"${SAMPLE_TRANSACTIONS.referencedOrder}","customer":"${SAMPLE_EMAILS.chen}","createdAt":"2026-06-14T14:23:01Z","intent":"CAPTURE"}')`,
      // A synced reporting row with no related order at all.
      `INSERT INTO synced_transactions
         (id, status, amount, currency, customer, created_at, intent, raw)
       VALUES ('9JU83741FF2938471', 'REFUNDED', 25.00, 'USD',
               '${SAMPLE_EMAILS.obi}', '2026-06-13T09:12:44Z', 'CAPTURE',
               '{"id":"9JU83741FF2938471","status":"REFUNDED","amount":25,"currency":"USD","customer":"${SAMPLE_EMAILS.obi}","createdAt":"2026-06-13T09:12:44Z","intent":"CAPTURE"}')`,
      // A reporting row whose raw archive is corrupt — the migration must
      // carry it through untouched rather than fail on it.
      `INSERT INTO synced_transactions
         (id, status, amount, currency, customer, created_at, intent, raw)
       VALUES ('2KL55555MN0000001', 'COMPLETED', 10.00, 'USD',
               'broken.raw@email.com', '2026-06-11T08:00:00Z', 'CAPTURE',
               'not json {')`,
      // An emulator Orders v2 order whose AUTHORIZE intent is genuine.
      `INSERT INTO synced_transactions
         (id, status, amount, currency, customer, created_at, intent, raw)
       VALUES ('${SAMPLE_ORDERS.authorized}', 'AUTHORIZED', 520.00, 'USD',
               '${SAMPLE_EMAILS.acme}', '2026-06-12T09:00:00Z', 'AUTHORIZE',
               '{"id":"${SAMPLE_ORDERS.authorized}","status":"AUTHORIZED","amount":520,"currency":"USD","customer":"${SAMPLE_EMAILS.acme}","createdAt":"2026-06-12T09:00:00Z","intent":"AUTHORIZE"}')`,
    ],
    "write",
  );
  legacy.close();
});

describe("synced_transactions migration — Order / PaymentTransaction split", () => {
  it("classifies synced rows as transactions and clears the invented intent", async () => {
    const { getDbForEnv } = await import("@/lib/db");
    const db = await getDbForEnv("offline");

    const res = await db.execute(
      `SELECT row_key, kind, intent FROM synced_transactions
       WHERE row_key IN ('5TY05013RG002845M', '9JU83741FF2938471')
       ORDER BY row_key`,
    );
    expect(res.rows.map((r) => [String(r.kind), r.intent])).toEqual([
      ["transaction", null],
      ["transaction", null],
    ]);
  });

  it("keeps the emulator order's kind and its real intent", async () => {
    const { getDbForEnv } = await import("@/lib/db");
    const db = await getDbForEnv("offline");

    const res = await db.execute(
      `SELECT kind, intent, status FROM synced_transactions
       WHERE row_key = '${SAMPLE_ORDERS.authorized}'`,
    );
    expect(res.rows[0]).toMatchObject({
      kind: "order",
      intent: "AUTHORIZE",
      status: "AUTHORIZED",
    });
  });

  it("moves paypal_order_id into the reference id + type pair", async () => {
    const { getDbForEnv } = await import("@/lib/db");
    const db = await getDbForEnv("offline");

    const res = await db.execute(
      `SELECT paypal_reference_id, paypal_reference_id_type
       FROM synced_transactions WHERE row_key = '5TY05013RG002845M'`,
    );
    expect(res.rows[0]).toMatchObject({
      paypal_reference_id: SAMPLE_TRANSACTIONS.referencedOrder,
      paypal_reference_id_type: "ODR",
    });

    // A row PayPal reported no reference for claims none.
    const none = await db.execute(
      `SELECT paypal_reference_id, paypal_reference_id_type
       FROM synced_transactions WHERE row_key = '9JU83741FF2938471'`,
    );
    expect(at(none.rows, 0).paypal_reference_id).toBeNull();
    expect(at(none.rows, 0).paypal_reference_id_type).toBeNull();
  });

  it("strips the invented intent from reporting rows' raw JSON only", async () => {
    const { getDbForEnv } = await import("@/lib/db");
    const db = await getDbForEnv("offline");

    const res = await db.execute(
      `SELECT row_key, raw FROM synced_transactions
       WHERE row_key IN ('5TY05013RG002845M', '9JU83741FF2938471', '${SAMPLE_ORDERS.authorized}')
       ORDER BY row_key`,
    );
    const migrated = res.rows.map((r) => ({
      id: String(r.row_key),
      raw: JSON.parse(String(r.raw)) as Record<string, unknown>,
    }));
    const reported = at(migrated, 0);
    const other = at(migrated, 1);
    const order = at(migrated, 2);

    // Reporting rows: the fabricated "CAPTURE" is gone from the archive too,
    // while everything PayPal-derived survives verbatim.
    expect(reported.raw).not.toHaveProperty("intent");
    expect(reported.raw).toMatchObject({
      id: "5TY05013RG002845M",
      amount: 149.99,
      fee: -4.65,
      paypalOrderId: SAMPLE_TRANSACTIONS.referencedOrder,
    });
    expect(other.raw).not.toHaveProperty("intent");

    // The order's archived intent is genuine and stays.
    expect(order.raw).toMatchObject({
      id: SAMPLE_ORDERS.authorized,
      intent: "AUTHORIZE",
    });
  });

  it("carries malformed raw through untouched instead of failing", async () => {
    const { getDbForEnv } = await import("@/lib/db");
    const db = await getDbForEnv("offline");

    const res = await db.execute(
      `SELECT kind, intent, raw FROM synced_transactions
       WHERE row_key = '2KL55555MN0000001'`,
    );
    expect(res.rows[0]).toMatchObject({
      kind: "transaction",
      intent: null,
      raw: "not json {",
    });
  });

  it("keeps every old id as the row key, so saved URLs still resolve", async () => {
    const { getDbForEnv } = await import("@/lib/db");
    const db = await getDbForEnv("offline");

    // Re-keying rows during the upgrade would break every bookmarked
    // /dashboard/payments/<id>. The old primary key was unique, so reusing it
    // as row_key is both safe and lossless.
    const res = await db.execute(
      `SELECT row_key, transaction_id, kind FROM synced_transactions
       ORDER BY row_key`,
    );
    expect(
      res.rows.map((r) => [
        String(r.row_key),
        r.transaction_id === null ? null : String(r.transaction_id),
        String(r.kind),
      ]),
    ).toEqual([
      // Reporting rows: the old id WAS PayPal's transaction_id, so it is
      // recovered into the column that now holds it.
      ["2KL55555MN0000001", "2KL55555MN0000001", "transaction"],
      ["5TY05013RG002845M", "5TY05013RG002845M", "transaction"],
      ["9JU83741FF2938471", "9JU83741FF2938471", "transaction"],
      // An order has no transaction_id at all — claiming one would invent it.
      [SAMPLE_ORDERS.authorized, null, "order"],
    ]);
  });

  it("resolves a migrated row by row key and by transaction id alike", async () => {
    const store = await import("@/lib/sync-store");
    const { withDbEnv } = await import("@/lib/db");

    const [byKey, byTransactionId] = await withDbEnv("offline", () =>
      Promise.all([
        store.getPaymentById("5TY05013RG002845M"),
        // Same string, but reached through the transaction_id fallback once a
        // later sync re-keys the row: it must still be exactly one match.
        store.countPaymentsByTransactionId("5TY05013RG002845M"),
      ]),
    );
    expect(byKey).toMatchObject({
      kind: "transaction",
      id: "5TY05013RG002845M",
      transactionId: "5TY05013RG002845M",
    });
    expect(byTransactionId).toBe(1);
  });

  it("loses no row and no money", async () => {
    const { getDbForEnv } = await import("@/lib/db");
    const db = await getDbForEnv("offline");

    const res = await db.execute(
      `SELECT COUNT(*) AS n, SUM(amount) AS total, SUM(fee) AS fees
       FROM synced_transactions`,
    );
    expect(Number(at(res.rows, 0).n)).toBe(4);
    expect(Number(at(res.rows, 0).total)).toBeCloseTo(704.99);
    expect(Number(at(res.rows, 0).fees)).toBeCloseTo(-4.65);
  });

  it("reads back through the store as the right union members", async () => {
    const store = await import("@/lib/sync-store");
    const { withDbEnv } = await import("@/lib/db");

    const [reported, ordered] = await withDbEnv("offline", () =>
      Promise.all([
        store.getPaymentById("5TY05013RG002845M"),
        store.getPaymentById(SAMPLE_ORDERS.authorized),
      ]),
    );

    expect(reported).toMatchObject({
      kind: "transaction",
      paypalReferenceId: SAMPLE_TRANSACTIONS.referencedOrder,
      paypalReferenceType: "ODR",
    });
    expect(reported).not.toHaveProperty("intent");
    expect(ordered).toMatchObject({ kind: "order", intent: "AUTHORIZE" });
  });

  it("is idempotent — re-running ensureSchema changes nothing", async () => {
    const { getDbForEnv, ensureSchema } = await import("@/lib/db");
    const db = await getDbForEnv("offline");

    await ensureSchema(db);
    await ensureSchema(db);

    const res = await db.execute(
      `SELECT row_key, kind, intent FROM synced_transactions ORDER BY row_key`,
    );
    expect(
      res.rows.map((r) => [String(r.row_key), String(r.kind), r.intent]),
    ).toEqual([
      ["2KL55555MN0000001", "transaction", null],
      ["5TY05013RG002845M", "transaction", null],
      ["9JU83741FF2938471", "transaction", null],
      [SAMPLE_ORDERS.authorized, "order", "AUTHORIZE"],
    ]);
  });
});

/**
 * The other side of the same gate: a file that reached `kind` + `row_key`
 * WITHOUT the reference pair. No ALTER ever adds that pair, so such a file
 * exists, and every read of it failed until the gate stopped calling it
 * current: getReportedTransactionsForOrder in lib/sync-store.ts, and the
 * CREATE INDEX for idx_st_reference in ensureSchema, which takes the whole
 * open down with it.
 */
describe("a table with kind and row_key but no reference pair", () => {
  it("is rebuilt, so the pair and its index exist afterwards", async () => {
    const { ensureSchema } = await import("@/lib/db");
    const db = createClient({ url: `file:${join(dir, "no-pair.db")}` });
    await db.batch(
      [
        `CREATE TABLE synced_transactions (
          row_key         TEXT PRIMARY KEY,
          transaction_id  TEXT,
          kind            TEXT NOT NULL DEFAULT 'transaction',
          status          TEXT NOT NULL,
          amount          REAL NOT NULL,
          currency        TEXT NOT NULL,
          paypal_order_id TEXT,
          customer        TEXT NOT NULL DEFAULT '',
          created_at      TEXT NOT NULL,
          intent          TEXT,
          raw             TEXT NOT NULL DEFAULT '{}'
        )`,
        `INSERT INTO synced_transactions
           (row_key, transaction_id, kind, status, amount, currency,
            paypal_order_id, customer, created_at)
         VALUES ('5TY05013RG002845M', '5TY05013RG002845M', 'transaction',
                 'COMPLETED', 149.99, 'USD',
                 '${SAMPLE_TRANSACTIONS.referencedOrder}',
                 '${SAMPLE_EMAILS.chen}', '2026-06-14T14:23:01Z')`,
      ],
      "write",
    );

    await ensureSchema(db);

    const row = await db.execute(
      `SELECT kind, amount, customer, paypal_reference_id,
              paypal_reference_id_type
         FROM synced_transactions WHERE row_key = '5TY05013RG002845M'`,
    );
    // The rebuild recovers the pair from paypal_order_id and loses nothing.
    expect(at(row.rows, 0)).toMatchObject({
      kind: "transaction",
      amount: 149.99,
      customer: SAMPLE_EMAILS.chen,
      paypal_reference_id: SAMPLE_TRANSACTIONS.referencedOrder,
      paypal_reference_id_type: "ODR",
    });

    // The index the journey's reporting lookup names, which could not be
    // created while the columns were missing.
    const indexes = await db.execute(
      `SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'synced_transactions'`,
    );
    expect(indexes.rows.map((r) => String(r.name))).toContain(
      "idx_st_reference",
    );

    db.close();
  });
});
