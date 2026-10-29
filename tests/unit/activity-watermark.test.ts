/**
 * The unseen-activity count and the watermark behind it (#146).
 *
 * The badge's whole claim is "this many items arrived since you last looked",
 * and every way of getting that wrong is a way of crying wolf:
 *
 *   • counting PayPal's clock (`created_at` / `received_at`) instead of
 *     PayPal Emulator's ingest time — a sync of a month of history would count zero,
 *     and the sample re-base would re-announce the entire seeded dataset
 *     every time offline mode boots after a day away;
 *   • re-stamping ingest time on an upsert — a subscriber's status change or
 *     a re-seeded sample delivery would read as brand-new;
 *   • counting an adopted database whose rows predate the column.
 *
 * Runs against a real SQLite file, through the real store functions, because
 * every one of those failures lives in SQL rather than in TypeScript.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@libsql/client";
import { join } from "node:path";
import {
  sandboxDbFile,
  tempDataDir,
  TEST_PROFILE_ID,
} from "../support/temp-data-dir";
import type { DbEnv } from "@/lib/state-store";
import type { ReceivedEvent } from "@/lib/webhook-store";
import type { PaymentRecord, Subscriber } from "@/types";

const dir = tempDataDir("activity-watermark", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

// The adopted file below is a PROFILE's file: sandbox data is per-profile, so
// both the path on disk and the explicit routing name the same id.
const SANDBOX_ENV: DbEnv = { sandbox: TEST_PROFILE_ID };

/** Business time: PayPal's clock, deliberately old. */
const LONG_AGO = "2026-01-05T09:00:00.000Z";

const order: PaymentRecord = {
  kind: "order",
  intent: "CAPTURE",
  id: "ORD-ACTIVITY-1",
  status: "COMPLETED",
  amount: 25,
  currency: "USD",
  customer: "watermark.buyer@example.com",
  createdAt: LONG_AGO,
};

const delivery: ReceivedEvent = {
  id: "WH-ACTIVITY-1",
  type: "PAYMENT.CAPTURE.COMPLETED",
  receivedAt: LONG_AGO,
  headers: { "paypal-transmission-id": "WH-ACTIVITY-1" },
  rawBody: JSON.stringify({
    id: "WH-EVT-ACTIVITY-1",
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    resource_type: "capture",
    resource: { id: "CAP-ACTIVITY-1" },
  }),
  forwarded: true,
  attempts: [],
  verification: "verified",
};

const subscriber: Subscriber = {
  id: "I-ACTIVITY-1",
  planId: "P-ACTIVITY",
  planName: "Watermark plan",
  email: "watermark.buyer@example.com",
  status: "ACTIVE",
  nextBillingDate: "2026-10-01",
  price: { amount: 9, currency: "USD" },
  createdAt: LONG_AGO,
};

describe("the activity watermark", () => {
  it("starts at the moment the database is created, so nothing is unseen", async () => {
    const { getActivitySeenAt, countActivityIngestedSince } =
      await import("@/lib/activity-store");

    const seenAt = await getActivitySeenAt();
    expect(seenAt, "ensureSchema seeds the watermark row").toMatch(
      /^20\d\d-\d\d-\d\dT/,
    );
    expect(await countActivityIngestedSince(seenAt)).toBe(0);
  });

  it("counts rows by INGEST time, not by the timestamps PayPal sent", async () => {
    const { insertPayment, upsertSubscriber } =
      await import("@/lib/sync-store");
    const { addEvent } = await import("@/lib/webhook-store");
    const { countActivityIngestedSince, getActivitySeenAt } =
      await import("@/lib/activity-store");

    // The mark this file opened with — the instant the database was created,
    // which is strictly before these writes. The three rows that follow
    // carry business timestamps months OLDER than it, so a
    // `created_at > watermark` count answers 0 for all three.
    const before = await getActivitySeenAt();

    await insertPayment(order, "emulator");
    await addEvent(delivery);
    await upsertSubscriber(subscriber);

    expect(await countActivityIngestedSince(before)).toBe(3);
    // One per source, so no source is silently missing from the sum.
    const { getDb } = await import("@/lib/db");
    const db = await getDb();
    for (const [table, column] of [
      ["synced_transactions", "created_at"],
      ["webhook_events", "received_at"],
      ["subscribers", "created_at"],
    ]) {
      const row = await db.execute({
        sql: `SELECT COUNT(*) AS n FROM ${table} WHERE first_seen_at > ? AND ${column} = ?`,
        args: [before, LONG_AGO],
      });
      expect(Number(row.rows[0]?.n), table).toBe(1);
    }
  });

  it("clears when the page is marked as seen", async () => {
    const { countActivityIngestedSince, getActivitySeenAt, markActivitySeen } =
      await import("@/lib/activity-store");

    await markActivitySeen();
    expect(await countActivityIngestedSince(await getActivitySeenAt())).toBe(0);
  });

  it("only ever moves forward, so a stale tab cannot re-announce items", async () => {
    const { getActivitySeenAt, markActivitySeen } =
      await import("@/lib/activity-store");

    const current = await getActivitySeenAt();
    await markActivitySeen(LONG_AGO);
    expect(await getActivitySeenAt()).toBe(current);
  });

  it("leaves ingest time alone when a stored row is re-upserted", async () => {
    const { insertPayment, upsertSubscriber } =
      await import("@/lib/sync-store");
    const { addEvent } = await import("@/lib/webhook-store");
    const { countActivityIngestedSince, getActivitySeenAt } =
      await import("@/lib/activity-store");
    const seenAt = await getActivitySeenAt();

    // Every re-write path the app actually takes: a status advance on a
    // payment, a re-delivery of the same event (what the sample re-base and a
    // poller re-fetch do), and a subscriber lifecycle change.
    await insertPayment({ ...order, status: "REFUNDED" }, "emulator");
    await addEvent({ ...delivery, receivedAt: new Date().toISOString() });
    await upsertSubscriber({ ...subscriber, status: "SUSPENDED" });

    expect(await countActivityIngestedSince(seenAt)).toBe(0);
  });

  it("does not re-announce the sample payments on a second Reload samples", async () => {
    // Through the real seed, because that is where this broke: the reseed
    // cleared the table in a call BEFORE replacePayments, which carries
    // `first_seen_at` forward by upserting the rows it keeps instead of
    // deleting and rewriting them. Clearing first left nothing to upsert
    // onto, so all 21 sample payments were stamped as ingested now and the
    // badge announced them again on every reload. Nothing shorter shows it:
    // the carry-forward only matters when a caller replaces rows it already
    // owns, and the reseed is the only caller offline that does.
    const { seedOfflineData } = await import("@/lib/emulator/seed");
    const { countActivityIngestedSince, getActivitySeenAt, markActivitySeen } =
      await import("@/lib/activity-store");

    await seedOfflineData("manual");
    await markActivitySeen();
    const seenAt = await getActivitySeenAt();

    await seedOfflineData("manual");

    // The sample events and subscribers the reseed genuinely re-adds are
    // still announced; the payments it merely rewrites are not.
    const { getDb } = await import("@/lib/db");
    const db = await getDb();
    const payments = await db.execute({
      sql: `SELECT COUNT(*) AS n FROM synced_transactions
             WHERE first_seen_at > ?`,
      args: [seenAt],
    });
    expect(Number(payments.rows[0]?.n ?? -1)).toBe(0);
    expect(await countActivityIngestedSince(seenAt)).toBeLessThan(20);
  });

  it("survives the sample re-base, which moves business time only", async () => {
    const { getDb } = await import("@/lib/db");
    const { getActivitySeenAt, countActivityIngestedSince } =
      await import("@/lib/activity-store");
    const seenAt = await getActivitySeenAt();
    const db = await getDb();

    // What refreshSampleTimestamps does to every row it owns: shift the
    // business-time columns forward onto "now". first_seen_at is not in any
    // of its column lists (lib/sample-freshness.ts) — this is that promise,
    // asserted through the count that depends on it.
    await db.execute(
      `UPDATE synced_transactions SET created_at  = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    );
    await db.execute(
      `UPDATE webhook_events      SET received_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    );
    await db.execute(
      `UPDATE subscribers         SET created_at  = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    );

    expect(await countActivityIngestedSince(seenAt)).toBe(0);
  });
});

describe("a database adopted from a build without ingest time", () => {
  const legacyPath = join(dir, sandboxDbFile(TEST_PROFILE_ID));

  beforeAll(async () => {
    // The shipped schema minus first_seen_at, with one row per source. Only
    // the columns the migration reads are needed here.
    const db = createClient({ url: `file:${legacyPath}` });
    await db.execute(
      `CREATE TABLE synced_transactions (
         row_key TEXT PRIMARY KEY, transaction_id TEXT,
         kind TEXT NOT NULL DEFAULT 'transaction', event_code TEXT,
         status TEXT NOT NULL, amount REAL NOT NULL, currency TEXT NOT NULL,
         fee REAL, paypal_reference_id TEXT, paypal_reference_id_type TEXT,
         refunded_amount REAL NOT NULL DEFAULT 0,
         customer TEXT NOT NULL DEFAULT '',
         customer_name TEXT NOT NULL DEFAULT '',
         created_at TEXT NOT NULL, updated_at TEXT, intent TEXT,
         raw TEXT NOT NULL DEFAULT '{}')`,
    );
    await db.execute(
      `CREATE TABLE webhook_events (
         id TEXT PRIMARY KEY, type TEXT NOT NULL, received_at TEXT NOT NULL,
         headers TEXT NOT NULL DEFAULT '{}', raw_body TEXT NOT NULL DEFAULT '',
         forwarded INTEGER NOT NULL DEFAULT 0,
         attempts TEXT NOT NULL DEFAULT '[]',
         verification TEXT NOT NULL DEFAULT 'unverified')`,
    );
    await db.execute(
      `CREATE TABLE subscribers (
         id TEXT PRIMARY KEY, plan_id TEXT NOT NULL DEFAULT '',
         plan_name TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
         status TEXT NOT NULL DEFAULT 'ACTIVE',
         next_billing_date TEXT NOT NULL DEFAULT '—',
         amount REAL NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'USD',
         created_at TEXT NOT NULL, raw TEXT NOT NULL DEFAULT '{}')`,
    );
    await db.execute({
      sql: `INSERT INTO synced_transactions
              (row_key, status, amount, currency, created_at)
            VALUES ('LEGACY-1', 'COMPLETED', 10, 'USD', ?)`,
      args: [LONG_AGO],
    });
    await db.execute({
      sql: `INSERT INTO webhook_events (id, type, received_at)
            VALUES ('LEGACY-WH-1', 'PAYMENT.CAPTURE.COMPLETED', ?)`,
      args: [LONG_AGO],
    });
    await db.execute({
      sql: `INSERT INTO subscribers (id, created_at) VALUES ('LEGACY-SUB-1', ?)`,
      args: [LONG_AGO],
    });
    db.close();
  });

  it("backfills ingest time from each row's own business time", async () => {
    const { getDbForEnv, ensureSchema } = await import("@/lib/db");
    const db = await getDbForEnv(SANDBOX_ENV);
    // Idempotency: the whole migration again must change nothing.
    await ensureSchema(db);

    for (const table of [
      "synced_transactions",
      "webhook_events",
      "subscribers",
    ]) {
      const rows = await db.execute(`SELECT first_seen_at FROM ${table}`);
      expect(
        rows.rows.map((r) => r.first_seen_at),
        table,
      ).toEqual([LONG_AGO]);
    }
  });

  it("reports nothing unseen: an adopted database is history, not news", async () => {
    const { getDbForEnv, withDbEnv } = await import("@/lib/db");
    const { countActivityIngestedSince, getActivitySeenAt } =
      await import("@/lib/activity-store");
    await getDbForEnv(SANDBOX_ENV);

    const unseen = await withDbEnv(SANDBOX_ENV, async () =>
      countActivityIngestedSince(await getActivitySeenAt()),
    );
    expect(unseen).toBe(0);
  });
});
