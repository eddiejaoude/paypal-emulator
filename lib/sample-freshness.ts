import "server-only";

import { getDb } from "./db";
import { LIKE_ESCAPE, likeStartsWith } from "./sql-like";
import {
  MOCK_EVENT_ID_PREFIX,
  MOCK_REQUEST_ID_PREFIX,
  SAMPLE_DISPUTE_ID_PREFIX,
  SAMPLE_INVOICE_ID_PREFIX,
  SAMPLE_PAYOUT_ID_PREFIX,
} from "./sample-ids";
import {
  mockPayments,
  mockPlans,
  mockSubscribers,
  mockWebhookEndpoints,
} from "./mock";
import { eventUpserts, getSampleDeliveries } from "./webhook-store";
import type { ReceivedEvent } from "./webhook-store";
import { signWebhookDelivery } from "./emulator/signature";
import { SYNC_DATA_TYPES } from "./sync-store";
import { isOrder } from "@/types";
import type { InValue } from "@libsql/client";

/**
 * Keeping the seeded sample dataset current.
 *
 * The sample rows are authored RELATIVE to "now" (lib/mock.ts hoursAgo,
 * lib/sample-events.ts daysAgo, lib/sample-requests.ts minutesAgo) so a first
 * boot shows a live-looking dashboard. That relativity is computed once, at
 * seed time, and then persisted: the offline seeder only re-runs when the
 * payments table is empty, so a `.paypal-emulator/offline.db` created a week ago serves
 * a week-old showcase — every activity item reading "11d ago" (#104).
 *
 * So on an offline boot the sample dataset is SHIFTED forward by its own age:
 * `now − (newest sample timestamp)`, applied to every timestamp of every
 * sample row the markers below name. Two properties make that safe to run
 * against a database a developer has been building in:
 *
 *   • Uniform. One offset for every row and column it touches, so the
 *     dataset's internal story is preserved exactly — a capture still lands
 *     after its order, a subscription's next billing date still sits in the
 *     future, and sarah.chen's purchase history still spans months. The one
 *     seeded table left out is the catalog product, for the reason recorded
 *     beside SAMPLE_ROW_MARKERS.
 *   • Gated on the sample marker. Every statement below is restricted to rows
 *     the seeder wrote (see SAMPLE_ROW_MARKERS), so an emulator-created order,
 *     a real tunnel delivery or a request the developer's own app recorded is
 *     never touched. The offline gate in ensureOfflineSeed() is a second
 *     fence: nothing here can reach a synced sandbox database.
 *
 * The seeded deliveries are re-dated WHOLE — receipt time, forward-attempt
 * log, the `PayPal-Transmission-Time` header and every timestamp inside the
 * body — and then RE-SIGNED, because PayPal Emulator minted and signed those
 * deliveries itself with its own published offline key (lib/emulator/
 * signature.ts). Leaving the envelope behind would have put a last-week
 * `create_time` and transmission time in the drawer of a row the feed dates
 * two hours ago: the very contradiction #104 is about, one click deeper.
 * Re-signing keeps the guarantee that replaying a seeded delivery verifies
 * SUCCESS. Only MOCK-RCV-* rows qualify — a WH-MOCK-* emulator delivery, a
 * PAYPAL-EMULATOR-POLL-* forward and a real tunnel delivery are records of something
 * that happened at a particular moment, and nothing here touches them.
 *
 * What is deliberately NOT rewritten: the `raw` archive columns — a
 * write-only record of the original API object, never read back (see
 * PAYMENT_COLUMNS in lib/sync-store.ts).
 */

/**
 * How stale the samples have to look before they are re-based. A boot inside
 * this window leaves the data alone: the rows still read as hours old, which
 * is what they are, and a shift on every page load would be churn.
 */
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/** A `?, ?, …` list of the right length for an IN clause. */
function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

/** A WHERE fragment plus its arguments. */
interface Marker {
  sql: string;
  args: InValue[];
}

/** `id LIKE 'PREFIX%'` — the marker for every table keyed by a sample prefix. */
function idPrefixMarker(prefix: string, idColumn = "id"): Marker {
  return {
    sql: `${idColumn} LIKE ? ${LIKE_ESCAPE}`,
    args: [likeStartsWith(prefix)],
  };
}

/** `id IN (…)` — the marker for tables the fixtures give stable ids. */
function idListMarker(ids: string[]): Marker {
  return { sql: `id IN (${placeholders(ids.length)})`, args: ids };
}

/**
 * Which rows the offline seeder wrote, per table.
 *
 * Payments are the one table without a single id column to match on: a sample
 * ORDER is keyed by its own Orders v2 id, but a sample REPORTING row's
 * row_key is derived from its fields — its relative `createdAt` among them
 * (lib/payment-key.ts) — so the key a week-old database stored is not the key
 * this process would mint. PayPal's `transaction_id` is fixed in the fixture,
 * so that is what identifies those two rows.
 *
 * The seeded catalog product (lib/mock.ts mockProducts) is deliberately NOT
 * here, and a table added later needs a reason as good to stay out. Its
 * `createdAt` is absolute and older than every sample plan, so a shift that
 * moves the plans forward and leaves the product where it is can only widen
 * the gap: the parent never post-dates the children that bill for it. The
 * value is observable, so this is a shape decision rather than a shortcut —
 * the wire serves it as `create_time` on GET /v1/catalogs/products
 * (productWire, lib/emulator/handlers/plans.ts), and an old absolute date is
 * what a parent should carry beside plans dated last week. PayPal Emulator's own
 * screens read the product for its id alone (LiveProduct is `{ id, name }`,
 * lib/catalog/diff.ts), so no page can present it as a stale showcase.
 */
const SAMPLE_ROW_MARKERS = {
  payments: (): Marker => {
    const orderKeys = mockPayments.filter(isOrder).map((p) => p.id);
    const transactionIds = mockPayments
      .filter((p) => !isOrder(p))
      .map((p) => p.transactionId);
    return {
      sql:
        `(row_key IN (${placeholders(orderKeys.length)}) ` +
        `OR transaction_id IN (${placeholders(transactionIds.length)}))`,
      args: [...orderKeys, ...transactionIds],
    };
  },
  events: (): Marker => idPrefixMarker(MOCK_EVENT_ID_PREFIX),
  apiLogs: (): Marker => idPrefixMarker(MOCK_REQUEST_ID_PREFIX),
  disputes: (): Marker => idPrefixMarker(SAMPLE_DISPUTE_ID_PREFIX),
  invoices: (): Marker => idPrefixMarker(SAMPLE_INVOICE_ID_PREFIX),
  // One prefix covers both payout tables: a sample batch and its sample
  // items all wear it, so the batch header and the items it owns are shifted
  // by the same offset and the batch never lands after its own items.
  payoutBatches: (): Marker => idPrefixMarker(SAMPLE_PAYOUT_ID_PREFIX),
  payoutItems: (): Marker => idPrefixMarker(SAMPLE_PAYOUT_ID_PREFIX),
  subscribers: (): Marker => idListMarker(mockSubscribers.map((s) => s.id)),
  plans: (): Marker => idListMarker(mockPlans.map((p) => p.id)),
  endpoints: (): Marker => idListMarker(mockWebhookEndpoints.map((e) => e.id)),
} as const;

/**
 * `column` moved by `offset`, or the stored value when it holds no date.
 *
 * SQLite's own date arithmetic, so the shift is one UPDATE per table rather
 * than a read-modify-write of every row. The output format is the one every
 * writer here stores (`toISOString()`), and the COALESCE covers the columns
 * that are not always timestamps: `subscribers.next_billing_date` is unset
 * for a cancelled subscriber (NEXT_BILLING_UNSET, and "—" in rows earlier
 * builds wrote), and strftime answers NULL for both.
 */
function shifted(column: string): string {
  return `COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, ?), ${column})`;
}

/** `SET a = shifted(a), b = shifted(b)` plus one offset argument per column. */
function shiftColumns(columns: string[], offset: string) {
  return {
    sql: columns.map((c) => `${c} = ${shifted(c)}`).join(", "),
    args: columns.map(() => offset),
  };
}

/**
 * The newest sample timestamp on file, or null when no sample rows remain.
 *
 * Read from the three tables the seeder fills with near-now rows — the
 * showcase payments (hours), the received events (hours) and the recorded
 * requests (minutes) — so the newest of them IS, to within minutes, the
 * instant the dataset was seeded. The tables whose fixtures are dated history
 * (plans, subscribers, endpoints) cannot be the maximum and are left out of
 * the probe; the shift still moves them.
 *
 * Only creation/receipt columns are considered. `next_billing_date` is a
 * FUTURE date by design and would answer a shift that runs the dataset
 * backwards.
 */
async function newestSampleAt(): Promise<string | null> {
  const db = await getDb();
  const payments = SAMPLE_ROW_MARKERS.payments();
  const events = SAMPLE_ROW_MARKERS.events();
  const apiLogs = SAMPLE_ROW_MARKERS.apiLogs();
  const result = await db.execute({
    sql: `SELECT MAX(newest) AS newest FROM (
            SELECT MAX(created_at)  AS newest FROM synced_transactions WHERE ${payments.sql}
            UNION ALL
            SELECT MAX(received_at) AS newest FROM webhook_events      WHERE ${events.sql}
            UNION ALL
            SELECT MAX(created_at)  AS newest FROM api_logs            WHERE ${apiLogs.sql}
          )`,
    args: [...payments.args, ...events.args, ...apiLogs.args],
  });
  const newest = result.rows[0]?.newest;
  return typeof newest === "string" ? newest : null;
}

/**
 * Re-base the seeded sample dataset onto "now" when it has gone stale, and
 * report how far it moved (0 = it was current, or there is nothing seeded).
 *
 * One batch, so readers never see a half-shifted dataset and a failure rolls
 * the whole re-base back.
 */
export async function refreshSampleTimestamps(): Promise<number> {
  const newestAt = await newestSampleAt();
  if (newestAt === null) return 0;

  const shiftMs = Date.now() - Date.parse(newestAt);
  if (!Number.isFinite(shiftMs) || shiftMs < STALE_AFTER_MS) return 0;

  // SQLite's modifier syntax; milliseconds preserved, so ordering within the
  // dataset survives to the millisecond.
  const offset = `+${(shiftMs / 1000).toFixed(3)} seconds`;
  const db = await getDb();

  // Every column that moves is NAMED below, one list per table, and that is
  // load-bearing for more than readability: `first_seen_at` (the ingest time
  // the Activity badge counts, lib/activity-store.ts) is a column on
  // synced_transactions, webhook_events and subscribers, and it must NOT
  // move. It records when PayPal Emulator learned about a row — which this re-base
  // does not change — so shifting it would re-announce the whole seeded
  // dataset as new activity on the first boot after a day away. Do not add
  // it here, and do not replace these lists with "every TEXT column".
  const statements = [
    update(
      "synced_transactions",
      ["created_at", "updated_at"],
      offset,
      SAMPLE_ROW_MARKERS.payments(),
    ),
    update(
      "subscribers",
      ["created_at", "next_billing_date", "trial_ends_at"],
      offset,
      SAMPLE_ROW_MARKERS.subscribers(),
    ),
    update("synced_plans", ["created_at"], offset, SAMPLE_ROW_MARKERS.plans()),
    update(
      "synced_webhook_endpoints",
      ["created_at"],
      offset,
      SAMPLE_ROW_MARKERS.endpoints(),
    ),
    update("api_logs", ["created_at"], offset, SAMPLE_ROW_MARKERS.apiLogs()),
    // The link rows copy their call's timestamp and the timeline panel orders
    // by it, so they move with the call rather than being left behind
    // (issue #283 item 14). The same prefix finds them: a link's `log_id` IS
    // the sample id the prefix matches.
    update(
      "api_log_resources",
      ["created_at"],
      offset,
      idPrefixMarker(MOCK_REQUEST_ID_PREFIX, "log_id"),
    ),
    update(
      "disputes",
      ["created_at", "updated_at"],
      offset,
      SAMPLE_ROW_MARKERS.disputes(),
    ),
    // The invoice DATES move with the rest: `invoice_date` and `due_date` are
    // dates with no time, and strftime keeps that form, so a shifted invoice
    // still reads as issued last week and due next month.
    update(
      "invoices",
      ["invoice_date", "due_date", "created_at", "updated_at"],
      offset,
      SAMPLE_ROW_MARKERS.invoices(),
    ),
    update(
      "payout_batches",
      ["created_at", "updated_at", "completed_at"],
      offset,
      SAMPLE_ROW_MARKERS.payoutBatches(),
    ),
    update(
      "payout_items",
      ["created_at", "updated_at"],
      offset,
      SAMPLE_ROW_MARKERS.payoutItems(),
    ),
    shiftSeedMetadata(offset),
    shiftSeedRuns(offset),
    // The deliveries go through the store's own upsert, so the columns
    // derived from a body — payload_event_id and the resource refs — are
    // re-derived from the body this rewrote.
    ...eventUpserts(await reDatedSampleDeliveries(shiftMs)),
  ];

  await db.batch(statements, "write");
  return shiftMs;
}

/** One table's shift: every timestamp column, sample rows only. */
function update(
  table: string,
  columns: string[],
  offset: string,
  marker: Marker,
) {
  const set = shiftColumns(columns, offset);
  return {
    sql: `UPDATE ${table} SET ${set.sql} WHERE ${marker.sql}`,
    args: [...set.args, ...marker.args],
  };
}

/**
 * Every seeded delivery, moved by `shiftMs` and re-signed.
 *
 * A delivery is one fact told four times — the row's receipt time, the
 * forward-attempt log, the `PayPal-Transmission-Time` header and whatever
 * timestamps the body carries (`create_time`, a resource `update_time`, …) —
 * so all four move together or the drawer contradicts the feed. The signature
 * covers the id, the transmission time and the body bytes, so it is recomputed
 * over what this produced: `signWebhookDelivery` is the same function the
 * seeder and the emulator sign with and the receive route checks
 * (verifyRawDelivery), which is what keeps a replayed sample verifying.
 */
async function reDatedSampleDeliveries(
  shiftMs: number,
): Promise<ReceivedEvent[]> {
  const deliveries = await getSampleDeliveries();
  return deliveries.map((delivery) => {
    const receivedAt = shiftIso(delivery.receivedAt, shiftMs);
    const rawBody = reDatedBody(delivery.rawBody, shiftMs);
    const headers = { ...delivery.headers };
    const transmissionTime = headers["paypal-transmission-time"]
      ? shiftIso(headers["paypal-transmission-time"], shiftMs)
      : receivedAt;
    headers["paypal-transmission-time"] = transmissionTime;
    headers["paypal-transmission-sig"] = signWebhookDelivery(
      delivery.id,
      transmissionTime,
      rawBody,
    );
    return {
      ...delivery,
      receivedAt,
      rawBody,
      headers,
      attempts: delivery.attempts.map((attempt) => ({
        ...attempt,
        timestamp: shiftIso(attempt.timestamp, shiftMs),
      })),
    };
  });
}

/**
 * The body with every timestamp it carries moved, re-serialised compactly —
 * the form PayPal Emulator delivers in, and the form the signature is taken over.
 *
 * The walk looks for the SHAPE of an ISO-8601 instant rather than a list of
 * field names, so a payload that gains a `create_time` (or any other time
 * PayPal sends) is re-dated without this file having to learn about it. A body
 * that is not JSON is handed back untouched: those are bytes PayPal Emulator received,
 * not a fixture it may rewrite.
 */
function reDatedBody(rawBody: string, shiftMs: number): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return rawBody;
  }
  return JSON.stringify(shiftDeep(parsed, shiftMs));
}

function shiftDeep(value: unknown, shiftMs: number): unknown {
  if (typeof value === "string") return shiftIso(value, shiftMs);
  if (Array.isArray(value)) {
    return value.map((entry) => shiftDeep(entry, shiftMs));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        shiftDeep(entry, shiftMs),
      ]),
    );
  }
  return value;
}

/** An ISO-8601 instant: `2026-09-03T18:00:00`, optional fraction, then a zone. */
const ISO_INSTANT =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/**
 * An ISO-8601 instant moved by `shiftMs`, in the zone and to the precision it
 * was written with; anything that is not one is returned unchanged.
 *
 * Keeping the shape matters because these strings are payload fields a
 * developer's handler parses: a `create_time` that gained milliseconds, or
 * moved from `+02:00` to `Z`, would be a second change nobody asked for.
 */
function shiftIso(value: string, shiftMs: number): string {
  const match = ISO_INSTANT.exec(value);
  if (!match) return value;
  const shifted = Date.parse(value) + shiftMs;
  if (!Number.isFinite(shifted)) return value;
  // The zone group is not optional in ISO_INSTANT, so the default never
  // fires; Z is the neutral value it would take if it ever did.
  const [, , fraction = "", zone = "Z"] = match;
  // Rendered through UTC and then re-hung on the original zone: toISOString is
  // the one formatter that always agrees with what these writers store.
  const iso = new Date(
    shifted + (zone === "Z" ? 0 : zoneOffsetMs(zone)),
  ).toISOString();
  return `${iso.slice(0, 19)}${fractionOf(iso, fraction.length - 1)}${zone}`;
}

/** `.SSS…` to `digits` places, taken from a `toISOString()` result. */
function fractionOf(iso: string, digits: number): string {
  if (digits <= 0) return "";
  // toISOString carries exactly three; more than that is precision a Date
  // never held, so it is padded rather than invented.
  return `.${iso.slice(20, 23).slice(0, digits).padEnd(digits, "0")}`;
}

/** `+02:00` / `-05:30` as milliseconds. */
function zoneOffsetMs(zone: string): number {
  const sign = zone.startsWith("-") ? -1 : 1;
  const [hours = 0, minutes = 0] = zone.slice(1).split(":").map(Number);
  return sign * (hours * 3_600_000 + minutes * 60_000);
}

/**
 * The seed's own metadata moves with the rows it describes. Without this the
 * Overview header still dates the dataset from the original load ("Sample
 * data · loaded 7 days ago", read off sync_meta by lib/dashboard-metrics)
 * while every row it labels reads hours old.
 */
function shiftSeedMetadata(offset: string) {
  return {
    sql: `UPDATE sync_meta SET last_synced = ${shifted("last_synced")}
           WHERE data_type IN (${placeholders(SYNC_DATA_TYPES.length)})`,
    args: [offset, ...SYNC_DATA_TYPES],
  };
}

/** The same, for the "Sample data loaded" entry on the Sync History page. */
function shiftSeedRuns(offset: string) {
  const set = shiftColumns(["started_at", "finished_at"], offset);
  return {
    sql: `UPDATE sync_runs SET ${set.sql} WHERE kind = 'mock_load'`,
    args: set.args,
  };
}
