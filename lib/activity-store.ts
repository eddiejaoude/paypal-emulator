import "server-only";

import { ACTIVITY_SEEN_KEY, getDb } from "./db";
import { nowIso } from "@/lib/now";

/**
 * The activity watermark and the unseen count — the storage half of the
 * Activity badge (#146).
 *
 * Both live in the ENVIRONMENT's own database file, not in the shared state
 * file: lib/state-store.ts is deliberately cross-environment (see its header),
 * so a watermark there would measure offline rows against a mark set in
 * sandbox. Per-environment counting falls out of the file layout for free.
 *
 * The count is over INGEST time — `first_seen_at`, written once when PayPal Emulator
 * stores a row — and never over `created_at`/`received_at`, which are
 * PayPal's clock: a sync of a month of history is dated in the past and
 * would count zero, and the sample re-base moves the seeded set forward
 * wholesale and would count all of it (lib/sample-freshness.ts).
 */

/**
 * Ingest time per source table, with the fallback a row migrated in from
 * before `first_seen_at` existed reads as. Its business time is in the past,
 * so an adopted database is history rather than a feed full of news.
 */
const INGESTED_AT: Record<string, string> = {
  synced_transactions: "COALESCE(first_seen_at, created_at)",
  webhook_events: "COALESCE(first_seen_at, received_at)",
  subscribers: "COALESCE(first_seen_at, created_at)",
};

/**
 * The instant the developer last looked at the Activity feed, or null when no
 * mark has ever been written.
 *
 * Null means "count nothing": ensureSchema seeds this row when it creates the
 * database, so a missing one is a file written by a build older than the
 * feature — and everything in it is history, not news.
 */
export async function getActivitySeenAt(): Promise<string | null> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT value FROM paypal_emulator_config WHERE key = ? LIMIT 1`,
    args: [ACTIVITY_SEEN_KEY],
  });
  const value = result.rows[0]?.value;
  return typeof value === "string" ? value : null;
}

/**
 * Mark everything ingested up to `at` as seen. Written when the Activity page
 * is viewed — and again on every sync while it is open and visible, so items
 * the developer is directly looking at are never counted as unseen.
 *
 * Monotonic: the stored mark only ever moves forward. Two tabs, one of them
 * left open in the background, cannot walk the watermark backwards and
 * re-announce items the other one has already shown.
 */
export async function markActivitySeen(at: string = nowIso()): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `INSERT INTO paypal_emulator_config (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value)`,
    args: [ACTIVITY_SEEN_KEY, at],
  });
}

/**
 * How many feed items were ingested after `seenAt` — payments, received
 * webhook deliveries and subscribers, the same three sources the feed builds
 * from (lib/activity.ts).
 *
 * Deliberately NOT api_logs: the recording proxy writes a row per proxied
 * request, so one Test Lab journey would push this past 40 and turn a feed
 * badge into a request counter. API Requests keeps its own page.
 *
 * Counted in SQL over all three tables at once — the badge is a number, and
 * reading rows to count them would make the rail's cost grow with the
 * database.
 */
export async function countActivityIngestedSince(
  seenAt: string | null,
): Promise<number> {
  if (seenAt === null) return 0;
  const db = await getDb();
  // One statement, one placeholder per source, both derived from the map
  // above — so a fourth source (disputes, when the feed grows one) is a
  // single line there and nothing here.
  const sources = Object.entries(INGESTED_AT);
  const result = await db.execute({
    sql:
      `SELECT ` +
      sources
        .map(
          ([table, ingestedAt]) =>
            `(SELECT COUNT(*) FROM ${table} WHERE ${ingestedAt} > ?)`,
        )
        .join(" + ") +
      ` AS count`,
    args: sources.map(() => seenAt),
  });
  return Number(result.rows[0]?.count ?? 0);
}
