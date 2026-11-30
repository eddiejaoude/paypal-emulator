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
import { beforeAll, describe, expect, it } from "vitest";
import {
  MOCK_EVENT_ID_PREFIX,
  MOCK_REQUEST_ID_PREFIX,
  SAMPLE_DISPUTE_ID_PREFIX,
  SAMPLE_EVENTS,
  SAMPLE_ORDERS,
} from "@/lib/sample-ids";
import { tempDataDir } from "../support/temp-data-dir";
import { NEXT_BILLING_UNSET } from "@/lib/subscription-status";
import type { Client } from "@libsql/client";
import { at, key } from "../support/at";

tempDataDir("freshness", {
  environment: "offline",
  credentials: false,
});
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
  return at(await rows(sql), 0);
}

/**
 * Put every stored row `BACKDATE_DAYS` into the past — the state a developer
 * who seeded last week and reopened PayPal Emulator today has on disk. Called while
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
      // The link rows carry their call's instant, and the timeline panel
      // orders by it, so they age with the calls or the re-base has nothing
      // to prove (issue #283 item 14).
      `UPDATE api_log_resources SET ${back("created_at")}`,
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

/**
 * A seeded delivery planted by this test, carrying the payload timestamps the
 * real fixtures will grow — one bare-Z, one with milliseconds, one on a
 * numeric zone — plus strings that merely look date-ish and must not move.
 */
const PLANTED_ID = `${MOCK_EVENT_ID_PREFIX}PLANTED`;
const PLANTED_BODY = JSON.stringify({
  id: "WH-PLANTED-EVENT-ID",
  event_type: "PAYMENT.CAPTURE.COMPLETED",
  create_time: "2026-08-20T09:15:00Z",
  resource_type: "capture",
  resource: {
    id: "CAP-PLANTED",
    status: "COMPLETED",
    create_time: "2026-08-20T09:15:00.250Z",
    update_time: "2026-08-20T11:45:30+02:00",
    invoice_id: "2026-08-20",
    amount: { value: "10.00", currency_code: "USD" },
    supplementary_data: { related_ids: { order_id: "ORD-PLANTED" } },
  },
  links: [{ href: "https://example.test/captures", rel: "self" }],
});

interface PlantedBody {
  create_time: string;
  resource: {
    create_time: string;
    update_time: string;
    invoice_id: string;
  };
  links: { href: string }[];
}

/** What the seeded rows looked like before the boot, for the shift maths. */
let seededBefore: {
  capturable: string;
  authorized: string;
  transactionIds: string[];
  plantedAt: string;
  eventReceivedAt: string;
  eventHeaderTime: string;
  eventSig: string;
  tunnelHeaders: string;
  tunnelRawBody: string;
  subscriber: string;
};

beforeAll(async () => {
  // Dynamic, for the reason given on `db` above: this file's env setup runs
  // before anything first reads the data dir. Belt and braces since #285,
  // when that read moved from module load to per use.
  const { getDb } = await import("@/lib/db");
  const { seedOfflineData, ensureOfflineSeed } =
    await import("@/lib/emulator/seed");
  const { addEvent } = await import("@/lib/webhook-store");
  const { signWebhookDelivery } = await import("@/lib/emulator/signature");
  const { addApiLog } = await import("@/lib/api-log-store");
  const { insertPayment } = await import("@/lib/sync-store");
  db = await getDb();

  await seedOfflineData("manual");
  await backDateEverything();
  const subscriber = String(
    (await one(`SELECT MAX(created_at) AS at FROM subscribers`)).at,
  );
  // A seeded delivery whose body carries payload timestamps, aged with the
  // rest of the dataset and signed exactly as the seeder signs — so the
  // re-base has an envelope to move, and something to re-sign, whatever the
  // shipped fixtures happen to carry today.
  const plantedAt = new Date(
    Date.now() - BACKDATE_DAYS * DAY_MS - 3 * 3_600_000,
  ).toISOString();
  await addEvent({
    id: PLANTED_ID,
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: plantedAt,
    headers: {
      "content-type": "application/json",
      "paypal-transmission-id": PLANTED_ID,
      "paypal-transmission-time": plantedAt,
      "paypal-transmission-sig": signWebhookDelivery(
        PLANTED_ID,
        plantedAt,
        PLANTED_BODY,
      ),
    },
    rawBody: PLANTED_BODY,
    forwarded: true,
    attempts: [
      {
        timestamp: plantedAt,
        targetUrl: "http://localhost:3000/api/webhooks/paypal",
        status: 200,
        latencyMs: 31,
      },
    ],
    verification: "paypal-emulator-signed",
    origin: "local",
    processed: true,
  });

  const capturable = await one(
    `SELECT created_at FROM synced_transactions WHERE row_key = '${SAMPLE_ORDERS.readyToCapture}'`,
  );
  const authorized = await one(
    `SELECT created_at FROM synced_transactions WHERE row_key = '${SAMPLE_ORDERS.authorized}'`,
  );
  const sampleEvent = await one(
    `SELECT received_at, headers FROM webhook_events WHERE id = '${SAMPLE_EVENTS.captureCompleted}'`,
  );
  const sampleHeaders = JSON.parse(String(sampleEvent.headers)) as Record<
    string,
    string
  >;

  // Everything the developer built next to the samples, all stamped with a
  // date the re-base must not touch.
  await insertPayment(
    {
      kind: "order",
      id: "ORD-DEVMADE",
      status: "COMPLETED",
      amount: 12.5,
      currency: "USD",
      customer: "dev@localhost",
      createdAt: REAL_ROW_AT,
      intent: "CAPTURE",
    },
    "emulator",
  );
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
  // A poll-mode forward: PayPal Emulator signed this one too, but it is a record of a
  // delivery that really happened, so the re-base must leave it alone.
  await addEvent({
    id: "PAYPAL-EMULATOR-POLL-REAL-1",
    type: "PAYMENT.CAPTURE.REFUNDED",
    receivedAt: REAL_ROW_AT,
    headers: {
      "paypal-transmission-id": "PAYPAL-EMULATOR-POLL-REAL-1",
      "paypal-transmission-time": REAL_ROW_AT,
    },
    rawBody: JSON.stringify({
      id: "POLLED-EVENT-ID",
      create_time: REAL_ROW_AT,
    }),
    forwarded: true,
    attempts: [],
    verification: "polled",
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

  const tunnel = await one(
    `SELECT headers, raw_body FROM webhook_events WHERE id = 'WH-TUNNEL-REAL-1'`,
  );
  seededBefore = {
    capturable: String(capturable.created_at),
    authorized: String(authorized.created_at),
    transactionIds: (
      await rows(
        `SELECT transaction_id FROM synced_transactions WHERE transaction_id IS NOT NULL`,
      )
    ).map((r) => String(r.transaction_id)),
    plantedAt,
    eventReceivedAt: String(sampleEvent.received_at),
    eventHeaderTime: key(sampleHeaders, "paypal-transmission-time"),
    eventSig: key(sampleHeaders, "paypal-transmission-sig"),
    tunnelHeaders: String(tunnel.headers),
    tunnelRawBody: String(tunnel.raw_body),
    subscriber,
  };

  // The boot a developer's `npm run dev` performs: the store is not empty, so
  // this re-bases instead of re-seeding.
  await ensureOfflineSeed();
});

describe("offline boot — re-basing a stale sample dataset", () => {
  it("moves the sample rows forward by the dataset's own age", async () => {
    const capturable = await one(
      `SELECT created_at FROM synced_transactions WHERE row_key = '${SAMPLE_ORDERS.readyToCapture}'`,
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
         SELECT MAX(received_at) AS at FROM webhook_events WHERE id LIKE '${MOCK_EVENT_ID_PREFIX}%'
         UNION ALL
         SELECT MAX(created_at)  AS at FROM api_logs WHERE id LIKE '${MOCK_REQUEST_ID_PREFIX}%'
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
      `SELECT created_at FROM synced_transactions WHERE row_key = '${SAMPLE_ORDERS.readyToCapture}'`,
    );
    const authorized = await one(
      `SELECT created_at FROM synced_transactions WHERE row_key = '${SAMPLE_ORDERS.authorized}'`,
    );
    const gapMs =
      Date.parse(String(capturable.created_at)) -
      Date.parse(String(authorized.created_at));

    // Exact, because this is the invariant: the re-base moves every row by
    // one offset, so whatever the two were apart before it they are apart
    // after it.
    expect(gapMs).toBe(
      Date.parse(seededBefore.capturable) - Date.parse(seededBefore.authorized),
    );
    // To the second, because this is the fixtures' INTENT rather than an
    // invariant: each authored timestamp comes from its own `Date.now()` read
    // in lib/mock.ts, so the pair is 3h apart give or take the millisecond
    // that passed between those two reads. Asserted exact, this failed about
    // one run in N with `expected 10799999 to be 10800000`, and it failed
    // inside the pre-push gate, where a flake costs a whole push (#271).
    expect(Math.round(gapMs / 1_000)).toBe(3 * 3_600);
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
      `SELECT received_at, attempts FROM webhook_events WHERE id = '${SAMPLE_EVENTS.captureCompleted}'`,
    );
    expect(hoursOld(String(event.received_at))).toBeLessThan(24);
    // The forward-attempt log inside the row moves with the receipt it
    // belongs to — a delivery cannot have been retried a week before it
    // arrived.
    const attempts = JSON.parse(String(event.attempts)) as {
      timestamp: string;
    }[];
    expect(attempts).toHaveLength(1);
    expect(hoursOld(at(attempts, 0).timestamp)).toBeLessThan(24);

    const apiLog = await one(
      `SELECT MAX(created_at) AS at FROM api_logs WHERE id LIKE '${MOCK_REQUEST_ID_PREFIX}%'`,
    );
    expect(hoursOld(String(apiLog.at))).toBeLessThan(24);

    // A recorded call's resource links copy its instant, and the timeline
    // panel beside a payment orders by theirs, so a link left behind reads as
    // a call from last week on a payment from today (issue #283 item 14).
    const strandedLinks = await one(
      `SELECT COUNT(*) AS count
         FROM api_log_resources r
         JOIN api_logs l ON l.id = r.log_id
        WHERE l.id LIKE '${MOCK_REQUEST_ID_PREFIX}%'
          AND r.created_at <> l.created_at`,
    );
    expect(Number(strandedLinks.count)).toBe(0);

    const dispute = await one(
      `SELECT MAX(updated_at) AS at FROM disputes WHERE id LIKE '${SAMPLE_DISPUTE_ID_PREFIX}%'`,
    );
    expect(hoursOld(String(dispute.at))).toBeLessThan(48);

    const subscriber = await one(
      `SELECT MAX(created_at) AS at FROM subscribers`,
    );
    // Authored with an absolute date on purpose (the customer journey), so
    // the test is that it moved by the offset, not that it is recent.
    const subscriberShiftMs =
      Date.parse(String(subscriber.at)) - Date.parse(seededBefore.subscriber);
    expect(subscriberShiftMs).toBeGreaterThanOrEqual(BACKDATE_DAYS * DAY_MS);
    expect(subscriberShiftMs).toBeLessThan(BACKDATE_DAYS * DAY_MS + 3_600_000);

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
    // not turn the unset value into a date (or a NULL). Rows earlier builds
    // wrote hold "—" here rather than "", and strftime answers NULL for
    // both, so the same COALESCE covers them.
    const cancelled = await one(
      `SELECT next_billing_date FROM subscribers WHERE status = 'CANCELLED'`,
    );
    expect(cancelled.next_billing_date).toBe(NEXT_BILLING_UNSET);
  });

  it("re-dates a seeded delivery's whole envelope, header included", async () => {
    const event = await one(
      `SELECT received_at, headers FROM webhook_events WHERE id = '${SAMPLE_EVENTS.captureCompleted}'`,
    );
    const headers = JSON.parse(String(event.headers)) as Record<string, string>;
    // The feed reads the receipt time and the drawer reads the header, so a
    // header left behind puts last week's transmission time one click under a
    // row the feed dates two hours ago (#104's own complaint, moved deeper).
    expect(hoursOld(key(headers, "paypal-transmission-time"))).toBeLessThan(24);
    expect(
      Date.parse(key(headers, "paypal-transmission-time")) -
        Date.parse(seededBefore.eventHeaderTime),
    ).toBe(
      Date.parse(String(event.received_at)) -
        Date.parse(seededBefore.eventReceivedAt),
    );
  });

  it("re-signs what it re-dated, so a replayed sample still verifies", async () => {
    const { verifyRawDelivery } = await import("@/lib/emulator/signature");
    const event = await one(
      `SELECT id, headers, raw_body, verification FROM webhook_events
        WHERE id = '${SAMPLE_EVENTS.captureCompleted}'`,
    );
    const headers = JSON.parse(String(event.headers)) as Record<string, string>;
    // Exactly the check the receive route runs on a replayed delivery
    // (app/api/webhooks/paypal/route.ts) — the signature covers the id, the
    // transmission time and the body bytes, all three of which just moved.
    expect(
      verifyRawDelivery({
        transmissionId: String(event.id),
        transmissionTime: key(headers, "paypal-transmission-time"),
        transmissionSig: key(headers, "paypal-transmission-sig"),
        rawBody: String(event.raw_body),
      }),
    ).toBe(true);
    // A new signature, not the old one carried over.
    expect(headers["paypal-transmission-sig"]).not.toBe(seededBefore.eventSig);
    expect(event.verification).toBe("paypal-emulator-signed");
  });

  it("moves the timestamps inside a delivery's body, keeping their shape", async () => {
    const event = await one(
      `SELECT received_at, raw_body FROM webhook_events WHERE id = '${PLANTED_ID}'`,
    );
    const body = JSON.parse(String(event.raw_body)) as PlantedBody;
    const original = JSON.parse(PLANTED_BODY) as PlantedBody;
    const moved = (before: string, after: string) =>
      Date.parse(after) - Date.parse(before);
    // The offset the ROW moved by — every time inside the body must match it,
    // or the drawer disagrees with the feed it sits under.
    const offset = moved(seededBefore.plantedAt, String(event.received_at));
    expect(offset).toBeGreaterThanOrEqual(BACKDATE_DAYS * DAY_MS);
    // The one field written to millisecond precision moves by exactly it.
    expect(
      moved(original.resource.create_time, body.resource.create_time),
    ).toBe(offset);
    // The two written to whole seconds keep that precision, so they can trail
    // the offset by under a second — the alternative is a payload field that
    // grew three decimal places nobody sent.
    expect(moved(original.create_time, body.create_time)).toBeGreaterThan(
      offset - 1000,
    );
    expect(moved(original.create_time, body.create_time)).toBeLessThanOrEqual(
      offset,
    );
    expect(
      moved(original.resource.update_time, body.resource.update_time),
    ).toBeGreaterThan(offset - 1000);
    // …in the zone and to the precision each was written with.
    expect(body.create_time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(body.resource.create_time).toMatch(/\.\d{3}Z$/);
    expect(body.resource.update_time).toMatch(/\+02:00$/);
    // Strings that merely look date-ish, and strings that are not times at
    // all, stay exactly as they were.
    expect(body.resource.invoice_id).toBe("2026-08-20");
    expect(at(body.links, 0).href).toBe("https://example.test/captures");
  });

  it("re-derives the columns that are read out of a body", async () => {
    const { payloadEventId } = await import("@/lib/webhook-store");
    const { extractEventRefs } = await import("@/lib/event-mapping");
    const event = await one(
      `SELECT raw_body, payload_event_id, resource_id, resource_type,
              related_order_id
         FROM webhook_events WHERE id = '${PLANTED_ID}'`,
    );
    // Those columns exist so no read has to parse raw_body; a rewrite of the
    // body that left them behind would silently unhook the feed, the
    // timelines and the dedupe index from the payload they describe.
    const rawBody = String(event.raw_body);
    const refs = extractEventRefs(rawBody);
    expect(event.payload_event_id).toBe(payloadEventId(rawBody));
    expect(event.resource_id).toBe(refs.resourceId);
    expect(event.resource_type).toBe(refs.resourceType);
    expect(event.related_order_id).toBe(refs.relatedOrderId);
    // Ids do not move when times do.
    expect(event.payload_event_id).toBe("WH-PLANTED-EVENT-ID");
    expect(event.related_order_id).toBe("ORD-PLANTED");
  });

  it("does not touch anything the developer's own work recorded", async () => {
    const payment = await one(
      `SELECT created_at FROM synced_transactions WHERE row_key = 'ORD-DEVMADE'`,
    );
    expect(payment.created_at).toBe(REAL_ROW_AT);

    // A tunnel delivery, envelope included: PayPal Emulator did not mint this one and
    // could not re-sign it, and the moment it arrived is a fact.
    const event = await one(
      `SELECT received_at, attempts, headers, raw_body FROM webhook_events
        WHERE id = 'WH-TUNNEL-REAL-1'`,
    );
    expect(event.received_at).toBe(REAL_ROW_AT);
    const attempts = JSON.parse(String(event.attempts)) as {
      timestamp: string;
    }[];
    expect(at(attempts, 0).timestamp).toBe(REAL_ROW_AT);
    expect(String(event.headers)).toBe(seededBefore.tunnelHeaders);
    expect(String(event.raw_body)).toBe(seededBefore.tunnelRawBody);

    // A poll-mode forward carries a PayPal Emulator signature too — and is still a
    // record of a delivery that happened, so it is not a sample.
    const polled = await one(
      `SELECT received_at, headers, raw_body FROM webhook_events
        WHERE id = 'PAYPAL-EMULATOR-POLL-REAL-1'`,
    );
    expect(polled.received_at).toBe(REAL_ROW_AT);
    expect(JSON.parse(String(polled.headers))["paypal-transmission-time"]).toBe(
      REAL_ROW_AT,
    );
    expect(JSON.parse(String(polled.raw_body)).create_time).toBe(REAL_ROW_AT);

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
      `SELECT created_at FROM synced_transactions WHERE row_key = '${SAMPLE_ORDERS.readyToCapture}'`,
    );
    await refreshSampleTimestamps();
    const after = await one(
      `SELECT created_at FROM synced_transactions WHERE row_key = '${SAMPLE_ORDERS.readyToCapture}'`,
    );
    expect(after.created_at).toBe(before.created_at);
  });
});
