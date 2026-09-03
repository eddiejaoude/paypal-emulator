/**
 * A week-old offline.db must not serve a week-old showcase.
 *
 * The sample rows are authored relative to "now", but that relativity is
 * computed once — at seed time — and then persisted, and the seeder only
 * re-runs when the payments table is empty. So an offline.db from last week
 * showed every activity item as "11d ago" (#104). On an offline boot the
 * sample rows are re-based onto now, and ONLY the sample rows: an emulator
 * order, a real tunnel delivery and a request the developer's own app
 * recorded keep the timestamps they were recorded with.
 *
 * Runs against a real SQLite file in a temp dir (same harness as
 * offline-seed-preserves-events.test.ts) — the guarantee is about SQL, so it
 * is tested in SQL.
 */
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Client } from "@libsql/client";

const dir = mkdtempSync(`${tmpdir()}/studio-freshness-`);
process.env.STUDIO_DATA_DIR = dir;
// Force offline: no credentials, explicit environment → offline.db.
process.env.PAYPAL_ENVIRONMENT = "offline";
delete process.env.PAYPAL_CLIENT_ID;
delete process.env.PAYPAL_CLIENT_SECRET;

/** How far the seeded dataset is put in the past before booting. */
const BACKDATE_DAYS = 7;
const DAY_MS = 86_400_000;

/** A timestamp no shift may ever move — the marker for "not a sample". */
const REAL_ROW_AT = "2020-01-01T00:00:00.000Z";

/** Age in hours — what every "is this stale?" assertion below is about. */
const hoursOld = (iso: string) => (Date.now() - Date.parse(iso)) / 3_600_000;

/**
 * The database under test. Opened in beforeAll, because every store module
 * has to be imported AFTER the env vars above are set — a static import would
 * resolve the data dir before this file's first statement ran.
 */
let db: Client;

/** Rows read back straight from SQLite, so nothing is mediated by a mapper. */
async function rows(sql: string): Promise<Record<string, unknown>[]> {
  const result = await db.execute(sql);
  return result.rows as unknown as Record<string, unknown>[];
}

async function one(sql: string): Promise<Record<string, unknown>> {
  const [row] = await rows(sql);
  expect(row).toBeDefined();
  return row;
}

/**
 * Put every stored row `BACKDATE_DAYS` into the past — the state a developer
 * who seeded last week and reopened Studio today has on disk. Called while
 * the database holds nothing BUT the seeded samples, so it needs no marker of
 * its own; the real rows are inserted afterwards.
 */
async function backDateEverything(): Promise<void> {
  const back = (column: string) =>
    `${column} = COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, '-${BACKDATE_DAYS} days'), ${column})`;
  await db.batch(
    [
      `UPDATE synced_transactions SET ${back("created_at")}, ${back("updated_at")}`,
      `UPDATE subscribers SET ${back("created_at")}, ${back("next_billing_date")}, ${back("trial_ends_at")}`,
      `UPDATE synced_plans SET ${back("created_at")}`,
      `UPDATE synced_webhook_endpoints SET ${back("created_at")}`,
      `UPDATE webhook_events SET ${back("received_at")}`,
      `UPDATE api_logs SET ${back("created_at")}`,
      `UPDATE disputes SET ${back("created_at")}, ${back("updated_at")}`,
      `UPDATE sync_meta SET ${back("last_synced")}`,
      `UPDATE sync_runs SET ${back("started_at")}, ${back("finished_at")}`,
      `UPDATE webhook_events
          SET attempts = (
                SELECT json_group_array(json(json_set(value, '$.timestamp',
                         strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(value, '$.timestamp'), '-${BACKDATE_DAYS} days'))))
                  FROM json_each(webhook_events.attempts))
        WHERE json_valid(attempts)`,
    ],
    "write",
  );
}

/** What the seeded rows looked like before the boot, for the shift maths. */
let seededBefore: {
  capturable: string;
  authorized: string;
  transactionIds: string[];
  eventHeaderTime: string;
  eventRawBody: string;
};

beforeAll(async () => {
  // Dynamic, for the reason given on `db` above: the data dir is read at
  // module load, so nothing may be imported before this file's env setup.
  const { getDb } = await import("@/lib/db");
  const { seedOfflineData, ensureOfflineSeed } =
    await import("@/lib/emulator/seed");
  const { addEvent } = await import("@/lib/webhook-store");
  const { addApiLog } = await import("@/lib/api-log-store");
  const { insertPayment } = await import("@/lib/sync-store");
  db = await getDb();

  await seedOfflineData();
  await backDateEverything();

  const capturable = await one(
    `SELECT created_at FROM synced_transactions WHERE row_key = 'ORD-APCAP1'`,
  );
  const authorized = await one(
    `SELECT created_at FROM synced_transactions WHERE row_key = 'ORD-AUTHZ1'`,
  );
  const sampleEvent = await one(
    `SELECT headers, raw_body FROM webhook_events WHERE id = 'MOCK-RCV-001'`,
  );
  seededBefore = {
    capturable: String(capturable.created_at),
    authorized: String(authorized.created_at),
    transactionIds: (
      await rows(
        `SELECT transaction_id FROM synced_transactions WHERE transaction_id IS NOT NULL`,
      )
    ).map((r) => String(r.transaction_id)),
    eventHeaderTime: String(
      JSON.parse(String(sampleEvent.headers))["paypal-transmission-time"],
    ),
    eventRawBody: String(sampleEvent.raw_body),
  };

  // Everything the developer built next to the samples, all stamped with a
  // date the re-base must not touch.
  await insertPayment({
    kind: "order",
    id: "ORD-DEVMADE",
    status: "COMPLETED",
    amount: 12.5,
    currency: "USD",
    customer: "dev@localhost",
    createdAt: REAL_ROW_AT,
    intent: "CAPTURE",
  });
  await addEvent({
    id: "WH-TUNNEL-REAL-1",
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: REAL_ROW_AT,
    headers: { "paypal-transmission-id": "WH-TUNNEL-REAL-1" },
    rawBody: JSON.stringify({ id: "WH-TUNNEL-REAL-1", resource: {} }),
    forwarded: true,
    attempts: [
      {
        timestamp: REAL_ROW_AT,
        targetUrl: "http://localhost:3000/api/webhooks/paypal",
        status: 200,
        latencyMs: 12,
      },
    ],
    verification: "verified",
  });
  await addApiLog({
    id: "REQ-DEVMADE-1",
    method: "POST",
    path: "/v2/checkout/orders",
    status: 201,
    durationMs: 18,
    target: "emulator",
    requestHeaders: {},
    requestBody: "{}",
    responseBody: "{}",
    createdAt: REAL_ROW_AT,
  });

  // The boot a developer's `npm run dev` performs: the store is not empty, so
  // this re-bases instead of re-seeding.
  await ensureOfflineSeed();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("offline boot — re-basing a stale sample dataset", () => {
  it("moves the sample rows forward by the dataset's own age", async () => {
    const capturable = await one(
      `SELECT created_at FROM synced_transactions WHERE row_key = 'ORD-APCAP1'`,
    );
    const shiftMs =
      Date.parse(String(capturable.created_at)) -
      Date.parse(seededBefore.capturable);
    // The offset is now − the NEWEST sample timestamp, so it is the back-date
    // plus however old that newest row already was when the dataset was
    // seeded: minutes, for the last of the sample API requests.
    expect(shiftMs).toBeGreaterThanOrEqual(BACKDATE_DAYS * DAY_MS);
    expect(shiftMs).toBeLessThan(BACKDATE_DAYS * DAY_MS + 3_600_000);
  });

  it("lands the newest sample row on now", async () => {
    // The anchor of the shift: after it, the freshest thing the seeder wrote
    // is current, and everything else keeps its distance behind it.
    const newest = await one(
      `SELECT MAX(at) AS at FROM (
         SELECT MAX(created_at)  AS at FROM synced_transactions WHERE row_key <> 'ORD-DEVMADE'
         UNION ALL
         SELECT MAX(received_at) AS at FROM webhook_events WHERE id LIKE 'MOCK-RCV-%'
         UNION ALL
         SELECT MAX(created_at)  AS at FROM api_logs WHERE id LIKE 'MOCK-REQ-%'
       )`,
    );
    expect(Date.now() - Date.parse(String(newest.at))).toBeLessThan(60_000);
  });

  it("reads the showcase rows as hours old, not days", async () => {
    const newest = await one(
      `SELECT MAX(created_at) AS at FROM synced_transactions
        WHERE row_key LIKE 'ORD-%' AND row_key <> 'ORD-DEVMADE'`,
    );
    const age = hoursOld(String(newest.at));
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThan(24);
  });

  it("keeps the dataset's internal story — one offset for every row", async () => {
    // Authored 1h and 4h ago (lib/mock.ts), so they must still sit 3h apart.
    const capturable = await one(
      `SELECT created_at FROM synced_transactions WHERE row_key = 'ORD-APCAP1'`,
    );
    const authorized = await one(
      `SELECT created_at FROM synced_transactions WHERE row_key = 'ORD-AUTHZ1'`,
    );
    const gapMs =
      Date.parse(String(capturable.created_at)) -
      Date.parse(String(authorized.created_at));
    expect(gapMs).toBe(
      Date.parse(seededBefore.capturable) - Date.parse(seededBefore.authorized),
    );
    expect(gapMs).toBe(3 * 3_600_000);
  });

  it("re-bases the sample reporting rows, which have no fixed row key", async () => {
    // A reporting row's row_key is derived from its own relative createdAt
    // (lib/payment-key.ts), so the key a week-old file stored is not the one
    // this process would mint — PayPal's transaction_id is the marker.
    expect(seededBefore.transactionIds.length).toBeGreaterThan(0);
    for (const transactionId of seededBefore.transactionIds) {
      const row = await one(
        `SELECT created_at FROM synced_transactions WHERE transaction_id = '${transactionId}'`,
      );
      expect(hoursOld(String(row.created_at))).toBeLessThan(24);
    }
  });

  it("re-bases every other table the seeder writes", async () => {
    const event = await one(
      `SELECT received_at, attempts FROM webhook_events WHERE id = 'MOCK-RCV-001'`,
    );
    expect(hoursOld(String(event.received_at))).toBeLessThan(24);
    // The forward-attempt log inside the row moves with the receipt it
    // belongs to — a delivery cannot have been retried a week before it
    // arrived.
    const attempts = JSON.parse(String(event.attempts)) as {
      timestamp: string;
    }[];
    expect(attempts).toHaveLength(1);
    expect(hoursOld(attempts[0].timestamp)).toBeLessThan(24);

    const apiLog = await one(
      `SELECT MAX(created_at) AS at FROM api_logs WHERE id LIKE 'MOCK-REQ-%'`,
    );
    expect(hoursOld(String(apiLog.at))).toBeLessThan(24);

    const dispute = await one(
      `SELECT MAX(updated_at) AS at FROM disputes WHERE id LIKE 'PP-D-SAMPLE-%'`,
    );
    expect(hoursOld(String(dispute.at))).toBeLessThan(48);

    const subscriber = await one(
      `SELECT MAX(created_at) AS at FROM subscribers`,
    );
    // Authored months back on purpose (the customer journey), so the test is
    // that it moved by the offset, not that it is recent.
    expect(Date.parse(String(subscriber.at))).toBeGreaterThan(
      Date.now() - 200 * DAY_MS,
    );

    // The header the dashboard dates the dataset with, and the Sync History
    // entry behind it, move with the rows they describe.
    const meta = await one(
      `SELECT last_synced FROM sync_meta WHERE data_type = 'transactions'`,
    );
    expect(hoursOld(String(meta.last_synced))).toBeLessThan(24);
    const run = await one(
      `SELECT started_at FROM sync_runs WHERE kind = 'mock_load'`,
    );
    expect(hoursOld(String(run.started_at))).toBeLessThan(24);
  });

  it("leaves a non-timestamp column alone", async () => {
    // A cancelled subscriber has no next billing date at all; the shift must
    // not turn "—" into a date (or a NULL).
    const cancelled = await one(
      `SELECT next_billing_date FROM subscribers WHERE status = 'CANCELLED'`,
    );
    expect(cancelled.next_billing_date).toBe("—");
  });

  it("never re-dates the signed envelope of a delivery", async () => {
    // Studio's HMAC is computed over the id + transmission time + body
    // (lib/emulator/signature.ts), so re-dating either would forge the
    // evidence and break "replaying a seeded event verifies SUCCESS".
    const event = await one(
      `SELECT headers, raw_body FROM webhook_events WHERE id = 'MOCK-RCV-001'`,
    );
    expect(JSON.parse(String(event.headers))["paypal-transmission-time"]).toBe(
      seededBefore.eventHeaderTime,
    );
    expect(String(event.raw_body)).toBe(seededBefore.eventRawBody);
  });

  it("does not touch anything the developer's own work recorded", async () => {
    const payment = await one(
      `SELECT created_at FROM synced_transactions WHERE row_key = 'ORD-DEVMADE'`,
    );
    expect(payment.created_at).toBe(REAL_ROW_AT);

    const event = await one(
      `SELECT received_at, attempts FROM webhook_events WHERE id = 'WH-TUNNEL-REAL-1'`,
    );
    expect(event.received_at).toBe(REAL_ROW_AT);
    const attempts = JSON.parse(String(event.attempts)) as {
      timestamp: string;
    }[];
    expect(attempts[0].timestamp).toBe(REAL_ROW_AT);

    const apiLog = await one(
      `SELECT created_at FROM api_logs WHERE id = 'REQ-DEVMADE-1'`,
    );
    expect(apiLog.created_at).toBe(REAL_ROW_AT);
  });

  it("is a no-op on a dataset that is already current", async () => {
    const { refreshSampleTimestamps } = await import("@/lib/sample-freshness");
    // The boot above re-based everything, so a second one has nothing to do —
    // which is what keeps this off the cost of every emulator request.
    expect(await refreshSampleTimestamps()).toBe(0);

    const before = await one(
      `SELECT created_at FROM synced_transactions WHERE row_key = 'ORD-APCAP1'`,
    );
    await refreshSampleTimestamps();
    const after = await one(
      `SELECT created_at FROM synced_transactions WHERE row_key = 'ORD-APCAP1'`,
    );
    expect(after.created_at).toBe(before.created_at);
  });
});
