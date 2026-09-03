import "server-only";

import { getDb } from "./db";
import { LIKE_ESCAPE, likeStartsWith } from "./sql-like";
import { MOCK_EVENT_ID_PREFIX } from "./webhook-health";
import { MOCK_REQUEST_ID_PREFIX } from "./sample-requests";
import {
  mockPayments,
  mockPlans,
  mockSubscribers,
  mockWebhookEndpoints,
} from "./mock";
import type { SyncDataType } from "./sync-store";
import { isOrder } from "@/types";
import type { InValue } from "@libsql/client";

/**
 * Keeping the seeded sample dataset current.
 *
 * The sample rows are authored RELATIVE to "now" (lib/mock.ts hoursAgo,
 * lib/sample-events.ts daysAgo, lib/sample-requests.ts minutesAgo) so a first
 * boot shows a live-looking dashboard. That relativity is computed once, at
 * seed time, and then persisted: the offline seeder only re-runs when the
 * payments table is empty, so a `.studio/offline.db` created a week ago serves
 * a week-old showcase — every activity item reading "11d ago" (#104).
 *
 * So on an offline boot the whole sample dataset is SHIFTED forward by its own
 * age: `now − (newest sample timestamp)`, applied to every timestamp of every
 * sample row. Two properties make that safe to run against a database a
 * developer has been building in:
 *
 *   • Uniform. One offset for every row and column, so the dataset's internal
 *     story is preserved exactly — a capture still lands after its order, a
 *     subscription's next billing date still sits in the future, and
 *     sarah.chen's purchase history still spans months.
 *   • Gated on the sample marker. Every statement below is restricted to rows
 *     the seeder wrote (see SAMPLE_ROW_MARKERS), so an emulator-created order,
 *     a real tunnel delivery or a request the developer's own app recorded is
 *     never touched. The offline gate in ensureOfflineSeed() is a second
 *     fence: nothing here can reach a synced sandbox or live database.
 *
 * What is deliberately NOT rewritten:
 *   • A delivery's signed envelope — `webhook_events.headers` (which carries
 *     PayPal-Transmission-Time) and `raw_body`. Studio's HMAC is computed over
 *     that exact id + time + body (lib/emulator/signature.ts), so re-dating
 *     them would forge evidence and break the replay-verifies-SUCCESS
 *     guarantee the samples exist to demonstrate.
 *   • The `raw` archive columns — a write-only record of the original API
 *     object, never read back (see PAYMENT_COLUMNS in lib/sync-store.ts).
 */

/**
 * How stale the samples have to look before they are re-based. A boot inside
 * this window leaves the data alone: the rows still read as hours old, which
 * is what they are, and a shift on every page load would be churn.
 */
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * The id prefix every seeded sample dispute carries — the marker that tells
 * them apart from nothing else today (disputes are offline-only) but that
 * keeps this file's rule uniform across tables. Consumed by seedOfflineData(),
 * which authors the ids, and by the marker below, which matches them.
 */
export const SAMPLE_DISPUTE_ID_PREFIX = "PP-D-SAMPLE-";

/** The data types seedOfflineData() stamps into sync_meta. */
const SEEDED_DATA_TYPES: SyncDataType[] = [
  "transactions",
  "plans",
  "webhook_endpoints",
  "webhook_events",
];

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
function idPrefixMarker(prefix: string): Marker {
  return {
    sql: `id LIKE ? ${LIKE_ESCAPE}`,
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
 * that are not always timestamps — `subscribers.next_billing_date` is "—" for
 * a cancelled subscriber, and strftime answers NULL for that.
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
    update(
      "webhook_events",
      ["received_at"],
      offset,
      SAMPLE_ROW_MARKERS.events(),
    ),
    update("api_logs", ["created_at"], offset, SAMPLE_ROW_MARKERS.apiLogs()),
    update(
      "disputes",
      ["created_at", "updated_at"],
      offset,
      SAMPLE_ROW_MARKERS.disputes(),
    ),
    shiftAttempts(offset),
    shiftSeedMetadata(offset),
    shiftSeedRuns(offset),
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
 * The forward-attempt log inside `webhook_events.attempts` — a JSON array of
 * entries, each with its own `timestamp`, rendered beside the delivery it
 * belongs to. Shifted in SQL over json_each so it stays in the same
 * transaction as the receipt time above; a row whose attempts are not valid
 * JSON is skipped rather than replaced with NULL.
 */
function shiftAttempts(offset: string) {
  const marker = SAMPLE_ROW_MARKERS.events();
  return {
    sql: `UPDATE webhook_events
             SET attempts = (
                   SELECT json_group_array(json(json_set(value, '$.timestamp',
                            COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(value, '$.timestamp'), ?),
                                     json_extract(value, '$.timestamp')))))
                     FROM json_each(webhook_events.attempts))
           WHERE ${marker.sql} AND json_valid(attempts)`,
    args: [offset, ...marker.args],
  };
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
           WHERE data_type IN (${placeholders(SEEDED_DATA_TYPES.length)})`,
    args: [offset, ...SEEDED_DATA_TYPES],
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
