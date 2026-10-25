/**
 * Migration-failure regression test for `addColumn` in lib/db.ts.
 *
 * The bug: `catch { return false }`. The comment claimed "column already
 * exists", but the catch also absorbed SQLITE_BUSY, an I/O error and a typo'd
 * statement — and the boolean is load-bearing. `addedResourceId` and
 * `addedFirstSeen` gate one-shot backfills, so a locked file during the first
 * open read as "column already there", the backfill was skipped, resource_id
 * and first_seen_at stayed NULL, and nothing ever retried: the schema pass
 * runs once per environment per process and the file records no version.
 *
 * These cases pin all three halves of the fix — which error text means
 * "already there" (taken from the driver, not from memory), that anything
 * else escapes, and that the backfills still fire exactly once.
 */
import { describe, expect, it } from "vitest";
import { createClient, LibsqlError } from "@libsql/client";
import type { Client, InStatement } from "@libsql/client";
import { join } from "node:path";
import { tempDataDir } from "../support/temp-data-dir";
import { at } from "../support/at";
import { SAMPLE_SUBSCRIBERS, SAMPLE_TRANSACTIONS } from "@/lib/sample-ids";

const dir = tempDataDir("add-column", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

/**
 * The two ids that are NOT sample data: a capture and a dispute resource id,
 * needed only so the assertions can name what the backfill extracted.
 */
const CAPTURE_ID = "3C679366HH908993F";
const DISPUTE_ID = "PP-D-27182";

// Imported inside each case, not at the top, so tempDataDir() above has
// already set PAYPAL_EMULATOR_DATA_DIR before lib/db first reads it. Belt and braces
// since #285: lib/db resolves the dir per use, so a static import would work
// too.

let files = 0;

/** A real, empty SQLite file of its own. Nothing here is stubbed. */
function freshDb(): Client {
  return createClient({ url: `file:${join(dir, `case-${files++}.db`)}` });
}

/** The SQL text of every statement a client executed, in order. */
function recording(client: Client): { db: Client; sql: string[] } {
  const sql: string[] = [];
  const execute = client.execute.bind(client);
  const db = Object.assign(client, {
    execute: (stmt: InStatement) => {
      sql.push(typeof stmt === "string" ? stmt : stmt.sql);
      return execute(stmt);
    },
  }) as Client;
  return { db, sql };
}

/** How many one-shot backfills the recorded pass actually ran. */
function backfills(sql: string[]): { resourceId: number; firstSeen: number } {
  return {
    resourceId: sql.filter((s) => s.includes("SET resource_id")).length,
    firstSeen: sql.filter((s) => /SET first_seen_at =/.test(s)).length,
  };
}

/**
 * A file one build behind: it has every table, but not the four
 * cross-reference columns or the three `first_seen_at` columns, so the ALTERs
 * in ensureSchema genuinely succeed and the backfills genuinely run.
 *
 * `synced_transactions` is deliberately given row_key + kind + a nullable
 * intent AND the paypal_reference_id pair so migratePaymentsTable finds it
 * current and leaves it alone: this case is about the ALTER backfill, not the
 * table rebuild (which has its own fallback for first_seen_at and would mask
 * it). The pair is part of "current" since that gate was widened, so without
 * it here the rebuild ran and this file's first_seen_at assertion passed by
 * accident.
 */
async function preMigrationDb(): Promise<Client> {
  const client = freshDb();
  await client.batch(
    [
      `CREATE TABLE webhook_events (
        id           TEXT PRIMARY KEY,
        type         TEXT NOT NULL,
        received_at  TEXT NOT NULL,
        headers      TEXT NOT NULL DEFAULT '{}',
        raw_body     TEXT NOT NULL DEFAULT '',
        forwarded    INTEGER NOT NULL DEFAULT 0,
        attempts     TEXT NOT NULL DEFAULT '[]'
      )`,
      `CREATE TABLE synced_transactions (
        row_key         TEXT PRIMARY KEY,
        transaction_id  TEXT,
        kind            TEXT NOT NULL DEFAULT 'transaction',
        status          TEXT NOT NULL,
        amount          REAL NOT NULL,
        currency        TEXT NOT NULL,
        customer        TEXT NOT NULL DEFAULT '',
        created_at      TEXT NOT NULL,
        intent          TEXT,
        paypal_reference_id      TEXT,
        paypal_reference_id_type TEXT,
        raw             TEXT NOT NULL DEFAULT '{}'
      )`,
      `CREATE TABLE subscribers (
        id                TEXT PRIMARY KEY,
        plan_id           TEXT NOT NULL DEFAULT '',
        plan_name         TEXT NOT NULL DEFAULT '',
        email             TEXT NOT NULL DEFAULT '',
        status            TEXT NOT NULL DEFAULT 'ACTIVE',
        next_billing_date TEXT NOT NULL DEFAULT '—',
        amount            REAL NOT NULL DEFAULT 0,
        currency          TEXT NOT NULL DEFAULT 'USD',
        created_at        TEXT NOT NULL,
        raw               TEXT NOT NULL DEFAULT '{}'
      )`,
      // A capture delivery, a dispute delivery (whose resource carries
      // dispute_id and no id at all) and a body that is not JSON.
      `INSERT INTO webhook_events (id, type, received_at, raw_body) VALUES
        ('WH-CAP-1', 'PAYMENT.CAPTURE.COMPLETED', '2026-06-14T14:23:01Z',
         '${JSON.stringify({
           resource_type: "capture",
           resource: {
             id: CAPTURE_ID,
             supplementary_data: {
               related_ids: { order_id: SAMPLE_TRANSACTIONS.referencedOrder },
             },
             billing_agreement_id: SAMPLE_SUBSCRIBERS.chen,
           },
         })}'),
        ('WH-DSP-1', 'CUSTOMER.DISPUTE.CREATED', '2026-06-15T09:01:00Z',
         '${JSON.stringify({
           resource_type: "dispute",
           resource: { dispute_id: DISPUTE_ID },
         })}'),
        ('WH-BAD-1', 'PAYMENT.CAPTURE.COMPLETED', '2026-06-16T09:01:00Z',
         'not json at all')`,
      `INSERT INTO synced_transactions
         (row_key, transaction_id, status, amount, currency, created_at)
       VALUES ('${SAMPLE_TRANSACTIONS.completed}',
               '${SAMPLE_TRANSACTIONS.completed}', 'COMPLETED', 149.99,
               'USD', '2026-06-14T14:23:01Z')`,
      `INSERT INTO subscribers (id, created_at)
       VALUES ('${SAMPLE_SUBSCRIBERS.chen}', '2026-05-01T10:00:00Z')`,
    ],
    "write",
  );
  return client;
}

describe("addColumn — which failures are a no-op", () => {
  it("reports an existing column by message, not by error code", async () => {
    // The whole fix rests on this text, so it is read off the driver rather
    // than assumed: libSQL surfaces SQLite's message verbatim behind the
    // code, and reuses SQLITE_ERROR for unrelated mistakes.
    const db = freshDb();
    await db.execute(`CREATE TABLE t (a TEXT)`);
    await db.execute(`ALTER TABLE t ADD COLUMN b TEXT`);

    const duplicate = await db.execute(`ALTER TABLE t ADD COLUMN b TEXT`).then(
      () => null,
      (err: unknown) => err,
    );
    expect(duplicate).toBeInstanceOf(LibsqlError);
    expect((duplicate as LibsqlError).code).toBe("SQLITE_ERROR");
    expect((duplicate as LibsqlError).message).toMatch(
      /duplicate column name/i,
    );

    // Same code, different fault — which is why the code cannot be the test.
    const typo = await db
      .execute(`ALTER TABLE no_such_table ADD COLUMN b TEXT`)
      .then(
        () => null,
        (err: unknown) => err,
      );
    expect((typo as LibsqlError).code).toBe("SQLITE_ERROR");
    expect((typo as LibsqlError).message).not.toMatch(/duplicate column name/i);

    db.close();
  });

  it("swallows only duplicate-column failures on a fresh database", async () => {
    const { ensureSchema } = await import("@/lib/db");
    // Every CREATE TABLE already carries every column, so all ~20 ALTERs
    // fail with duplicate column name. The pass must still complete, and
    // must not run a backfill for a column it did not add.
    const { db, sql } = recording(freshDb());
    await expect(ensureSchema(db)).resolves.toBeUndefined();
    expect(backfills(sql)).toEqual({ resourceId: 0, firstSeen: 0 });

    // Idempotent, as every open depends on.
    await expect(ensureSchema(db)).resolves.toBeUndefined();
    db.close();
  });

  it("propagates a locked database instead of skipping the backfill", async () => {
    const { ensureSchema } = await import("@/lib/db");
    const client = await preMigrationDb();
    const { db, sql } = recording(client);
    const execute = db.execute.bind(db);
    // One ALTER fails the way a file another process holds fails. Before the
    // fix this returned false and the resource_id backfill was skipped
    // silently, for the lifetime of the process.
    Object.assign(db, {
      execute: (stmt: InStatement) => {
        const text = typeof stmt === "string" ? stmt : stmt.sql;
        if (text.includes("ADD COLUMN resource_id")) {
          throw new LibsqlError("database is locked", "SQLITE_BUSY");
        }
        return execute(stmt);
      },
    });

    await expect(ensureSchema(db)).rejects.toMatchObject({
      code: "SQLITE_BUSY",
    });
    // Failed loudly rather than pretending the column was there.
    expect(backfills(sql).resourceId).toBe(0);
    client.close();
  });
});

describe("ensureSchema — one-shot backfills on a pre-migration database", () => {
  it("populates resource_id and first_seen_at, exactly once", async () => {
    const { ensureSchema } = await import("@/lib/db");
    const client = await preMigrationDb();
    const first = recording(client);
    await ensureSchema(first.db);

    // Each gate fired once: one resource_id UPDATE, one per first_seen_at
    // table.
    expect(backfills(first.sql)).toEqual({ resourceId: 1, firstSeen: 3 });

    const events = await client.execute(
      `SELECT id, resource_id, resource_type, related_order_id,
              related_subscription_id, first_seen_at
         FROM webhook_events ORDER BY id`,
    );
    expect(events.rows).toHaveLength(3);
    const bad = at(events.rows, 0);
    expect(String(bad.id)).toBe("WH-BAD-1");
    expect(bad.resource_id).toBeNull(); // json_valid guard held.
    const capture = at(events.rows, 1);
    expect(String(capture.resource_id)).toBe(CAPTURE_ID);
    expect(String(capture.resource_type)).toBe("capture");
    expect(String(capture.related_order_id)).toBe(
      SAMPLE_TRANSACTIONS.referencedOrder,
    );
    expect(String(capture.related_subscription_id)).toBe(
      SAMPLE_SUBSCRIBERS.chen,
    );
    // A dispute resource has no `id` — the COALESCE reads dispute_id.
    expect(String(at(events.rows, 2).resource_id)).toBe(DISPUTE_ID);

    // first_seen_at came off each table's own business-time column, never
    // "now": an adopted database must not announce itself as new activity.
    expect(String(at(events.rows, 1).first_seen_at)).toBe(
      "2026-06-14T14:23:01Z",
    );
    expect(String(at(events.rows, 2).first_seen_at)).toBe(
      "2026-06-15T09:01:00Z",
    );
    // The payment and subscriber copies then pass through the timestamp
    // rewrite later in ensureSchema, which keeps them in the fixed-width
    // UTC form their created_at is rewritten to (#862).
    const payments = await client.execute(
      `SELECT first_seen_at FROM synced_transactions`,
    );
    expect(String(at(payments.rows, 0).first_seen_at)).toBe(
      "2026-06-14T14:23:01.000Z",
    );
    // The value above is the ALTER's backfill, not the rebuild's fallback:
    // migratePaymentsTable left this table alone, so it still carries the
    // fixture's columns and none of the ones only a rebuild adds.
    const paymentColumns = await client.execute(
      `PRAGMA table_info(synced_transactions)`,
    );
    expect(paymentColumns.rows.map((row) => String(row.name))).not.toContain(
      "event_code",
    );
    const subs = await client.execute(`SELECT first_seen_at FROM subscribers`);
    expect(String(at(subs.rows, 0).first_seen_at)).toBe(
      "2026-05-01T10:00:00.000Z",
    );

    // A second pass over the now-current file: every ALTER is a duplicate,
    // so no gate opens and a developer's own edits survive untouched.
    await client.execute(
      `UPDATE webhook_events SET resource_id = 'EDITED', first_seen_at = 'EDITED'`,
    );
    const second = recording(client);
    await ensureSchema(second.db);
    expect(backfills(second.sql)).toEqual({ resourceId: 0, firstSeen: 0 });
    const after = await client.execute(
      `SELECT resource_id, first_seen_at FROM webhook_events WHERE id = 'WH-CAP-1'`,
    );
    expect(String(at(after.rows, 0).resource_id)).toBe("EDITED");
    expect(String(at(after.rows, 0).first_seen_at)).toBe("EDITED");

    client.close();
  });
});

describe("ensureSchema — subscribers stored before price_known existed (#881)", () => {
  it("marks exactly the 0 USD rows unknown, keeps their columns, and runs once", async () => {
    const { ensureSchema } = await import("@/lib/db");
    const client = await preMigrationDb();
    // Beside the fixture's own row (stored at the 0 USD column defaults): a
    // priced row, and a zero in a currency nothing would have invented.
    await client.execute(
      `INSERT INTO subscribers (id, amount, currency, created_at) VALUES
        ('I-PRICED', 29, 'USD', '2026-05-02T10:00:00Z'),
        ('I-ZERO-EUR', 0, 'EUR', '2026-05-03T10:00:00Z')`,
    );
    await ensureSchema(client);

    const read = async () =>
      (
        await client.execute(
          `SELECT id, amount, currency, price_known FROM subscribers ORDER BY id`,
        )
      ).rows.map((row) => ({
        id: String(row.id),
        amount: Number(row.amount),
        currency: String(row.currency),
        price_known: Number(row.price_known),
      }));
    expect(await read()).toEqual([
      // The invented price: flagged, and the stored columns left as they were.
      {
        id: SAMPLE_SUBSCRIBERS.chen,
        amount: 0,
        currency: "USD",
        price_known: 0,
      },
      { id: "I-PRICED", amount: 29, currency: "USD", price_known: 1 },
      { id: "I-ZERO-EUR", amount: 0, currency: "EUR", price_known: 1 },
    ]);

    // A row a later build stores at a stated 0 USD is not swept up by a
    // second pass: the gate only opens on the ALTER that adds the column.
    await client.execute(
      `INSERT INTO subscribers (id, amount, currency, price_known, created_at)
       VALUES ('I-STATED-ZERO', 0, 'USD', 1, '2026-05-04T10:00:00Z')`,
    );
    await ensureSchema(client);
    const stated = await client.execute(
      `SELECT price_known FROM subscribers WHERE id = 'I-STATED-ZERO'`,
    );
    expect(Number(at(stated.rows, 0).price_known)).toBe(1);

    client.close();
  });

  it("boundary, a backfill that fails takes its ALTER with it, so the next open retries", async () => {
    const { ensureSchema } = await import("@/lib/db");
    const client = await preMigrationDb();
    const batch = client.batch.bind(client);
    let failNext = true;
    // The backfill fails the way a file another process holds fails, on the
    // one open whose ALTER would have succeeded.
    Object.assign(client, {
      batch: (stmts: InStatement[], mode?: "write") => {
        const sql = stmts.map((s) => (typeof s === "string" ? s : s.sql));
        if (failNext && sql.some((s) => s.includes("SET price_known = 0"))) {
          failNext = false;
          return batch(
            [stmts[0] as InStatement, "SELECT * FROM no_such_table"],
            mode,
          );
        }
        return batch(stmts, mode);
      },
    });
    await expect(ensureSchema(client)).rejects.toThrow(/no_such_table/);
    const columns = await client.execute(`PRAGMA table_info(subscribers)`);
    expect(columns.rows.map((row) => String(row.name))).not.toContain(
      "price_known",
    );

    // The retry adds the column and flags the invented row after all.
    await ensureSchema(client);
    const row = await client.execute(
      `SELECT price_known FROM subscribers WHERE id = '${SAMPLE_SUBSCRIBERS.chen}'`,
    );
    expect(Number(at(row.rows, 0).price_known)).toBe(0);
    client.close();
  });
});
