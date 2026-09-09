import "server-only";

import type { Client, Row } from "@libsql/client";
import { getDb, REQUESTS_SEEN_KEY } from "./db";
import { nowIso } from "@/lib/now";
import { parseJson } from "./row-parse";
import { LIKE_ESCAPE, likeStartsWith } from "./sql-like";
import { MOCK_REQUEST_ID_PREFIX } from "./sample-ids";

/**
 * Recorded API requests — everything that flows through the /api/paypal
 * recording proxy. Request headers arrive with credential values already
 * masked, bodies are put through redactForStorage() (lib/redact.ts) and
 * truncated at ingest, and only the most recent MAX_LOGS rows are kept.
 */

export interface ApiLogEntry {
  id: string;
  method: string;
  /** Path + query string, e.g. "/v2/checkout/orders?page=1". */
  path: string;
  status: number;
  durationMs: number;
  /** Where the request was forwarded: emulator | sandbox | cassette. */
  target: string;
  /** PayPal's debug id (header or body), when present. */
  debugId?: string;
  /** Redacted, interesting-only request headers. */
  requestHeaders: Record<string, string>;
  requestBody: string;
  responseBody: string;
  createdAt: string;
}

/** Rows kept. Exceeded by up to PRUNE_EVERY between trims — see pruneApiLogs. */
const MAX_LOGS = 500;

/** How many inserts pass between trims. */
const PRUNE_EVERY = 50;

function rowToEntry(row: Row): ApiLogEntry {
  return {
    id: String(row.id),
    method: String(row.method),
    path: String(row.path),
    status: Number(row.status),
    durationMs: Number(row.duration_ms),
    target: String(row.target),
    debugId: row.debug_id ? String(row.debug_id) : undefined,
    requestHeaders: parseJson<Record<string, string>>(row.request_headers, {}),
    requestBody: String(row.request_body),
    responseBody: String(row.response_body),
    createdAt: String(row.created_at),
  };
}

/**
 * Delete the seeded sample requests — and ONLY those. Requests
 * the developer's own app genuinely made against the emulator are real
 * recordings and survive both a sample reload and the first real sync.
 */
export async function clearSampleApiLogs(): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `DELETE FROM api_logs WHERE id LIKE ? ${LIKE_ESCAPE}`,
    args: [likeStartsWith(MOCK_REQUEST_ID_PREFIX)],
  });
}

/** The column list + values for one recorded request. */
function apiLogInsert(entry: ApiLogEntry) {
  return {
    sql: `INSERT OR REPLACE INTO api_logs
            (id, method, path, status, duration_ms, target, debug_id,
             request_headers, request_body, response_body, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      entry.id,
      entry.method,
      entry.path,
      entry.status,
      entry.durationMs,
      entry.target,
      entry.debugId ?? null,
      JSON.stringify(entry.requestHeaders),
      entry.requestBody,
      entry.responseBody,
      entry.createdAt,
    ],
  };
}

/**
 * Inserts since the table was last trimmed.
 *
 * Seeded at PRUNE_EVERY so the FIRST insert of every process trims: the
 * counter is in-process state, and a fresh boot (or a dev hot reload) must
 * not be able to inherit an untrimmed table and then never look at it.
 */
let sinceLastPrune = PRUNE_EVERY;

/**
 * Keep api_logs bounded — a debug log, not an archive.
 *
 * This used to run a DELETE with a correlated subquery after EVERY insert,
 * i.e. on every request the developer's app proxied through Studio, to drop
 * nothing at all 99% of the time. Now it looks at most once per PRUNE_EVERY
 * inserts, and even then only issues the DELETE when the table is genuinely
 * over MAX_LOGS. The table can therefore overshoot the cap by up to
 * PRUNE_EVERY rows between trims, which is the point of the cap being a
 * round number rather than a promise.
 */
async function pruneApiLogs(db: Client): Promise<void> {
  sinceLastPrune += 1;
  if (sinceLastPrune < PRUNE_EVERY) return;
  sinceLastPrune = 0;
  const count = await db.execute(`SELECT COUNT(*) AS count FROM api_logs`);
  if (Number(count.rows[0]?.count ?? 0) <= MAX_LOGS) return;
  await db.execute({
    sql: `DELETE FROM api_logs WHERE id NOT IN
            (SELECT id FROM api_logs ORDER BY created_at DESC LIMIT ?)`,
    args: [MAX_LOGS],
  });
}

export async function addApiLog(entry: ApiLogEntry): Promise<void> {
  const db = await getDb();
  await db.execute(apiLogInsert(entry));
  await pruneApiLogs(db);
}

/**
 * Insert many recorded requests in one transaction — the sample-request
 * seeder, which writes a dozen of them on every offline reload and used to
 * pay a round trip (and, before this, a prune) for each one.
 */
export async function addApiLogs(entries: ApiLogEntry[]): Promise<void> {
  if (entries.length === 0) return;
  const db = await getDb();
  await db.batch(entries.map(apiLogInsert), "write");
  await pruneApiLogs(db);
}

/** Most recent requests, newest first. */
export async function getApiLogs(limit = 100): Promise<ApiLogEntry[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT * FROM api_logs ORDER BY created_at DESC LIMIT ?`,
    args: [limit],
  });
  return result.rows.map(rowToEntry);
}

/** The path every OAuth token exchange is recorded under. */
export const TOKEN_EXCHANGE_PATH = "/v1/oauth2/token";

/**
 * The recorded token exchanges, newest first — what the Settings token
 * inspector reads (lib/token-inspector.ts). Selected in SQL rather than by
 * pulling the whole log and filtering in JS: the exchange happens once every
 * nine hours while ordinary calls happen constantly, so the rows wanted here
 * are a sliver of a 500-row table.
 *
 * `likeStartsWith`, not equality: the proxy stores the path with its query
 * string, and PayPal's own examples append none — but a client that does
 * must still show up in its own inspector.
 */
export async function getTokenExchangeLogs(
  limit: number,
): Promise<ApiLogEntry[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT * FROM api_logs
           WHERE method = 'POST' AND path LIKE ? ${LIKE_ESCAPE}
           ORDER BY created_at DESC LIMIT ?`,
    args: [likeStartsWith(TOKEN_EXCHANGE_PATH), limit],
  });
  return result.rows.map(rowToEntry);
}

export async function countApiLogs(): Promise<number> {
  const db = await getDb();
  const result = await db.execute(`SELECT COUNT(*) AS count FROM api_logs`);
  return Number(result.rows[0]?.count ?? 0);
}

/**
 * The API Requests watermark and its unseen count — the storage half of the
 * badge on the API Requests nav row.
 *
 * Here rather than in lib/activity-store.ts, which owns the watermark
 * PATTERN: that store's own header records why it counts three tables and
 * "deliberately NOT api_logs", and this file is the one that knows what a
 * recorded request row is — its lifetime (MAX_LOGS, pruneApiLogs) and which
 * rows are fixtures rather than recordings. Splitting the SQL from the table
 * it reads would put a second owner on api_logs; the pattern is cheap to
 * repeat, the ownership is not.
 *
 * Counted over `created_at`, which for this table IS ingest time: the
 * recording proxy stamps it as it writes the row, and the only statement
 * that ever re-dates one is the sample re-base, which touches sample rows
 * alone (lib/sample-freshness.ts). So there is no separate `first_seen_at`
 * column here, unlike the three tables Activity counts, and none is needed.
 *
 * The seeded sample requests are excluded by id prefix, which is the one
 * place this differs from Activity's count: lib/sample-freshness.ts shifts
 * `api_logs.created_at` forward wholesale whenever the sample set goes
 * stale, so counting them would re-announce the same dozen fixtures every
 * time offline mode boots after a day away. A fixture never arrived.
 */

/**
 * The instant the developer last opened the API Requests page, or null when
 * no mark has ever been written.
 *
 * Null means "count nothing": ensureSchema seeds this row when it creates the
 * database, so a missing one is a file written by a build older than the
 * feature, and everything already recorded in it is history.
 */
export async function getRequestsSeenAt(): Promise<string | null> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT value FROM studio_config WHERE key = ? LIMIT 1`,
    args: [REQUESTS_SEEN_KEY],
  });
  const value = result.rows[0]?.value;
  return typeof value === "string" ? value : null;
}

/**
 * Mark every request recorded up to `at` as seen. Written when the API
 * Requests page is viewed, and again on every sync while it is open and
 * visible, so exchanges the developer is directly looking at are never
 * counted as unseen.
 *
 * Monotonic, like the activity mark: two tabs, one of them left open in the
 * background, cannot walk the watermark backwards and re-announce requests
 * the other one has already shown.
 */
export async function markRequestsSeen(at: string = nowIso()): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `INSERT INTO studio_config (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value)`,
    args: [REQUESTS_SEEN_KEY, at],
  });
}

/**
 * How many requests the proxy recorded after `seenAt`.
 *
 * A COUNT, not `getApiLogs().length`: the badge is a number, and reading up
 * to 500 rows with their bodies to measure one integer would make the rail's
 * cost grow with the log.
 */
export async function countApiLogsSince(
  seenAt: string | null,
): Promise<number> {
  if (seenAt === null) return 0;
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT COUNT(*) AS count FROM api_logs
           WHERE created_at > ? AND id NOT LIKE ? ${LIKE_ESCAPE}`,
    args: [seenAt, likeStartsWith(MOCK_REQUEST_ID_PREFIX)],
  });
  return Number(result.rows[0]?.count ?? 0);
}

/**
 * The badge's number: requests recorded since the developer last opened the
 * page. Composed here so the rail's two readers — the dashboard layout's
 * first paint and /api/studio/activity's refresh — cannot ask the question
 * two different ways.
 */
export async function getUnseenRequestCount(): Promise<number> {
  return countApiLogsSince(await getRequestsSeenAt());
}
