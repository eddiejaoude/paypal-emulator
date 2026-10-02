import "server-only";

import type { Client, Row } from "@libsql/client";
import { cache } from "react";
import { getDb, REQUESTS_SEEN_KEY } from "./db";
import { nowIso } from "@/lib/now";
import { parseJson } from "./row-parse";
import { LIKE_ESCAPE, likeStartsWith } from "./sql-like";
import { MOCK_REQUEST_ID_PREFIX } from "./sample-ids";
import {
  extractResourceRefs,
  isResourceKind,
  isResourceSource,
  type ResourceKind,
  type ResourceRef,
} from "./request-correlation";
import {
  callOutcome,
  CONNECTION_TEST_LOG_ID_PREFIX,
  groupFailures,
  isFailedStatus,
  type ErrorGroup,
  type ErrorInbox,
} from "./error-groups";
import type { ApiOutcome, TimeRange } from "./health-history";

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
  /**
   * The `PayPal-Request-Id` the caller sent, when it sent one.
   *
   * Absent rather than a placeholder when the header was not sent, and
   * absent on a row recorded before the column existed: the two are the same
   * absence and neither can be invented (lib/db.ts).
   */
  requestId?: string;
  /**
   * The recording session that was open when this call was ingested, as the
   * proxy resolved it (#444). Studio's own id: it names a row in `journeys`
   * and is never sent to PayPal.
   *
   * Absent means the call was recorded outside any recording session, which
   * is the honest answer and never a placeholder — a journey is built from
   * the calls its session captured, so a stand-in value here would hand a
   * journey evidence it never recorded.
   */
  sessionId?: string;
  /** Redacted, interesting-only request headers. */
  requestHeaders: Record<string, string>;
  requestBody: string;
  responseBody: string;
  createdAt: string;
  /**
   * The ids this call named, when the caller already has them.
   *
   * The proxy route passes them because it holds the WHOLE redacted response
   * before truncating it for storage: a Transaction Search page is tens of
   * kilobytes, the stored copy stops at 20 KB mid-string, and JSON that no
   * longer parses yields no ids at all rather than a prefix of them. Every
   * other writer stores exactly what it built, so the store extracts for
   * them (issue #283 item 14, found in review).
   */
  resourceRefs?: readonly ResourceRef[];
}

/** Rows kept. Exceeded by up to PRUNE_EVERY between trims — see pruneApiLogs. */
const MAX_LOGS = 500;

/** How many inserts pass between trims. */
const PRUNE_EVERY = 50;

/**
 * What the recording proxy appends to a body it cut at its storage cap, so a
 * reader can tell a stored body was truncated before trying to parse it
 * (the sandbox comparison refuses one by name, lib/emulator/contract-compare.ts).
 */
export const TRUNCATED_SUFFIX = "… [truncated]";

function rowToEntry(row: Row): ApiLogEntry {
  return {
    id: String(row.id),
    method: String(row.method),
    path: String(row.path),
    status: Number(row.status),
    durationMs: Number(row.duration_ms),
    target: String(row.target),
    debugId: row.debug_id ? String(row.debug_id) : undefined,
    requestId: row.request_id ? String(row.request_id) : undefined,
    requestHeaders: parseJson<Record<string, string>>(row.request_headers, {}),
    requestBody: String(row.request_body),
    responseBody: String(row.response_body),
    createdAt: String(row.created_at),
    ...(row.session_id ? { sessionId: String(row.session_id) } : {}),
  };
}

/**
 * Delete the seeded sample requests — and ONLY those. Requests
 * the developer's own app genuinely made against the emulator are real
 * recordings and survive both a sample reload and the first real sync.
 */
export async function clearSampleApiLogs(): Promise<void> {
  const db = await getDb();
  // The resource links go with them. SQLite enforces no foreign key here
  // (nothing turns `PRAGMA foreign_keys` on, see openDb in lib/db.ts), so
  // the child rows are deleted explicitly or they outlive their log row and
  // point a timeline at a call that is gone.
  await db.batch(
    [
      {
        sql: `DELETE FROM api_log_resources WHERE log_id LIKE ? ${LIKE_ESCAPE}`,
        args: [likeStartsWith(MOCK_REQUEST_ID_PREFIX)],
      },
      {
        sql: `DELETE FROM api_logs WHERE id LIKE ? ${LIKE_ESCAPE}`,
        args: [likeStartsWith(MOCK_REQUEST_ID_PREFIX)],
      },
    ],
    "write",
  );
}

/**
 * Everything one recorded request writes: the row, and the explicit resource
 * ids it names (lib/request-correlation.ts).
 *
 * The ids are extracted HERE when the writer did not already do it, once, at
 * insert time — the same trade lib/event-mapping.ts makes for a webhook
 * delivery. Every writer therefore gets correlation without knowing it
 * exists, and no read path re-parses a stored body to cross-reference a row.
 *
 * A writer that TRUNCATES its body must extract first and pass `resourceRefs`,
 * which the proxy route does: JSON cut off at 20 KB does not parse, so
 * extracting from the stored copy of a large Transaction Search answer found
 * no ids at all rather than the first few (found in review).
 *
 * The DELETE leads because the insert is `INSERT OR REPLACE`: a row written
 * again under the same id must not keep the previous answer's links.
 */
function apiLogStatements(entry: ApiLogEntry) {
  const refs =
    entry.resourceRefs ??
    extractResourceRefs({
      path: entry.path,
      responseBody: entry.responseBody,
    });
  return [
    {
      sql: `DELETE FROM api_log_resources WHERE log_id = ?`,
      args: [entry.id],
    },
    {
      sql: `INSERT OR REPLACE INTO api_logs
            (id, method, path, status, duration_ms, target, debug_id,
             request_headers, request_body, response_body, created_at,
             request_id, session_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        entry.requestId ?? null,
        entry.sessionId ?? null,
      ],
    },
    ...refs.map((ref, position) => ({
      sql: `INSERT OR REPLACE INTO api_log_resources
              (log_id, resource_id, resource_kind, source, created_at,
               position)
            VALUES (?, ?, ?, ?, ?, ?)`,
      args: [entry.id, ref.id, ref.kind, ref.source, entry.createdAt, position],
    })),
  ];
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
 *
 * The cap has one exemption: a call a journey depends on (#444). A recording
 * that is still open, and a journey the developer chose to save, keep every
 * call their session captured however far down the table it has fallen — a
 * journey whose evidence was swept is a journey that lies about what
 * happened. A discarded recording keeps nothing, so its calls are pruned
 * like any other.
 *
 * Asked as raw SQL against the `journeys` table rather than through
 * lib/journey-store.ts on purpose: that module READS this one, so importing
 * it back here would be a cycle. The status vocabulary is
 * JourneyStatus (lib/journey-model.ts).
 */
async function pruneApiLogs(db: Client): Promise<void> {
  sinceLastPrune += 1;
  if (sinceLastPrune < PRUNE_EVERY) return;
  sinceLastPrune = 0;
  const count = await db.execute(`SELECT COUNT(*) AS count FROM api_logs`);
  if (Number(count.rows[0]?.count ?? 0) <= MAX_LOGS) return;
  await db.batch(
    [
      {
        sql: `DELETE FROM api_logs
               WHERE id NOT IN
                     (SELECT id FROM api_logs ORDER BY created_at DESC LIMIT ?)
                 AND (session_id IS NULL
                      OR session_id NOT IN (SELECT recording_id FROM journeys
                                             WHERE status IN ('recording','saved')))`,
        args: [MAX_LOGS],
      },
      // Then the links whose call has just gone. Written as "no log row owns
      // this" rather than as the same window twice, so a row dropped by any
      // other path (clearSampleApiLogs, a factory reset) cannot leave a
      // child behind either.
      `DELETE FROM api_log_resources
        WHERE log_id NOT IN (SELECT id FROM api_logs)`,
    ],
    "write",
  );
}

export async function addApiLog(entry: ApiLogEntry): Promise<void> {
  const db = await getDb();
  await db.batch(apiLogStatements(entry), "write");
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
  await db.batch(entries.flatMap(apiLogStatements), "write");
  await pruneApiLogs(db);
}

/**
 * One recorded call by its own id.
 *
 * The journey inspector's seed lookup (#356): a developer opening a journey
 * from an API request row names the call, not a resource, and a call that
 * linked to no resource at all (a token exchange) can still be read as the
 * one thing that happened.
 */
export async function getApiLogById(
  id: string,
): Promise<ApiLogEntry | undefined> {
  if (!id) return undefined;
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT * FROM api_logs WHERE id = ? LIMIT 1`,
    args: [id],
  });
  const row = result.rows[0];
  return row ? rowToEntry(row) : undefined;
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

// ─── Correlation ─────────────────────────────────────────────────────────────
//
// Four lookups, all paginated on the server because a filtered list is
// still a list (issue #283 item 14). The first two have an index behind them:
//
//   • by resource id — idx_alr_resource_kind
//     (resource_id, resource_kind, created_at DESC), so an id plus its kind
//     and the sort are one range scan the LIMIT stops early, and the log
//     rows are then fetched by primary key. Without a kind the same index
//     answers the filter and the sort needs a temporary b-tree over the
//     matches, which is bounded by the table's own 500-row cap;
//   • by PayPal-Request-Id — idx_al_request_id (request_id). The filter is
//     the selective half (a handful of rows share an id: an attempt and its
//     retries), and the newest-first sort is over that handful;
//   • by error group (#355) — no index, deliberately. A group handle is a
//     hash of the group's key, which no column holds, so the lookup is
//     answered from getErrorInbox: the same request-cached read of the
//     ERROR_INBOX_WINDOW newest rows the inbox page renders. Its member ids
//     are paged in memory (errorGroupMemberIds), so the page that counted a
//     group and the page that lists it can never disagree;
//   • by health outcome in a window (#353) — a range on idx_al_created_at,
//     then classified in memory for the same reason a group is: the class
//     reads identifiers inside a failed body (healthMemberIds).
//
// Neither id lookup is a scan of api_logs, which is what an unindexed id
// filter over a table the proxy writes to on every call would be. The group
// and health lookups read windows the table's own cap already bounds.
//
// One more read sits beside these and is deliberately not one of them: the
// calls one recording session captured (getApiLogsForSession, #444). It
// answers with the whole window a journey is projected from rather than a
// page of it, and idx_al_session (session_id, created_at) covers both its
// filter and its order.

/**
 * Which id a filtered request list is about.
 *
 * A resource filter may name the KIND as well, and a timeline always does:
 * an id string is only unique within a kind. Orders v2 and Transaction
 * Search genuinely disagree here, because a reporting row's transaction id
 * can equal an order id, and a lookup on the id alone put one call on both
 * timelines, which is the merge issues #283 and #356 forbid. Omitting the
 * kind is for the Requests page, which is a log rather than a timeline and
 * says which kinds it found.
 *
 * An error group (#355) is named by the handle the recurring-error inbox
 * gave it, and answers with exactly the calls that group counted.
 *
 * A health filter (#353) names one outcome the Health page counted in one
 * window, and answers with the retained proxy calls that had it.
 */
export type ApiLogFilter =
  | { by: "resource"; value: string; kind?: ResourceKind }
  | { by: "requestId"; value: string }
  | { by: "errorGroup"; value: string }
  /**
   * One recorded call, by Studio's own row id: the link a workflow run
   * (#361) gives each step, which the proxy names in `x-studio-log-id`. A
   * primary-key read, and zero rows once the 500-row cap has pruned it.
   */
  | { by: "log"; value: string }
  | { by: "health"; outcome: ApiOutcome | "all"; range: TimeRange };

export interface ApiLogPage {
  logs: ApiLogEntry[];
  /** Matches in the whole table, not on this page — the pager needs it. */
  total: number;
}

/** How many recorded calls name this resource id, as this kind of resource. */
export async function countApiLogsForResource(
  resourceId: string,
  kind?: ResourceKind,
): Promise<number> {
  const db = await getDb();
  // One row per (log, resource) is the table's primary key, so counting rows
  // counts calls.
  const result = await db.execute({
    sql: `SELECT COUNT(*) AS count FROM api_log_resources
           WHERE resource_id = ?${kind ? " AND resource_kind = ?" : ""}`,
    args: kind ? [resourceId, kind] : [resourceId],
  });
  return Number(result.rows[0]?.count ?? 0);
}

/**
 * Every kind of resource this id has been named as, in kind order, narrowed
 * to one kind when the caller is asking on one timeline's behalf.
 *
 * Asked of the whole table rather than derived from the rows on screen: the
 * first version read the kinds off the page slice, so an id with 24 calls
 * said one kind on page 1 and two on page 2, and offered a timeline link on
 * the page where the second kind happened not to appear. The narrowing is
 * here rather than in the page because a URL that names a kind is asking one
 * timeline's question, and answering it with every kind made the link a
 * payment page emits say the id was two resources and drop the timeline link
 * it had just come from. Both found in review.
 *
 * The DISTINCT is answered from idx_alr_resource_kind without touching
 * api_logs.
 */
export async function resourceKindsForId(
  resourceId: string,
  kind?: ResourceKind,
): Promise<ResourceKind[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT DISTINCT resource_kind FROM api_log_resources
           WHERE resource_id = ?${kind ? " AND resource_kind = ?" : ""}
           ORDER BY resource_kind`,
    args: kind ? [resourceId, kind] : [resourceId],
  });
  return result.rows
    .map((row) => String(row.resource_kind))
    .filter(isResourceKind);
}

/**
 * One page of the calls a filter matches, newest first, with the total.
 *
 * Every match is returned, page by page: several calls naming one resource is
 * the normal case (a create, a failed capture, the capture that worked), and
 * so is several calls sharing one PayPal-Request-Id (an attempt and its
 * retry). A lookup that answered with THE call for an id would be picking one
 * row and calling it the answer.
 *
 * The error-group branch answers from the request-cached inbox rather than
 * from a query of its own, so the page that counted a group's calls and the
 * page that lists them read the same rows and can never disagree on which
 * calls belong to it.
 */
export async function getApiLogPage(
  filter: ApiLogFilter,
  window: { limit: number; offset: number },
): Promise<ApiLogPage> {
  const db = await getDb();
  const { limit, offset } = window;

  if (filter.by === "errorGroup" || filter.by === "health") {
    const ids =
      filter.by === "errorGroup"
        ? await errorGroupMemberIds(filter.value)
        : await healthMemberIds(db, filter.outcome, filter.range);
    const pageIds = ids.slice(offset, offset + limit);
    if (pageIds.length === 0) return { logs: [], total: ids.length };
    const result = await db.execute({
      sql: `SELECT * FROM api_logs
             WHERE id IN (${pageIds.map(() => "?").join(", ")})`,
      args: pageIds,
    });
    // The member list's own order, newest first, rather than a second ORDER
    // BY that could tie-break differently from the read that counted them.
    const byId = new Map(result.rows.map((row) => [String(row.id), row]));
    return {
      logs: pageIds.flatMap((id) => {
        const row = byId.get(id);
        return row ? [rowToEntry(row)] : [];
      }),
      total: ids.length,
    };
  }

  if (filter.by === "resource") {
    // `l.*` is every column rowToEntry reads — the filtered list renders the
    // same expandable rows as the unfiltered one, bodies included. The log id
    // after the timestamp is a tie-break so paging is stable when two calls
    // share a millisecond, not a claim that the id means anything: it is
    // Studio's own row key (`req-<ms>-<random>`), never PayPal's.
    const kindPredicate = filter.kind ? " AND r.resource_kind = ?" : "";
    const [result, total] = await Promise.all([
      db.execute({
        sql: `SELECT l.* FROM api_log_resources r
                JOIN api_logs l ON l.id = r.log_id
               WHERE r.resource_id = ?${kindPredicate}
               ORDER BY r.created_at DESC, r.log_id
               LIMIT ? OFFSET ?`,
        args: filter.kind
          ? [filter.value, filter.kind, limit, offset]
          : [filter.value, limit, offset],
      }),
      countApiLogsForResource(filter.value, filter.kind),
    ]);
    return { logs: result.rows.map(rowToEntry), total };
  }

  if (filter.by === "log") {
    // Offset past the one row is an empty page, the same answer a pager
    // gets past the end of any other filter.
    const entry = await getApiLogById(filter.value);
    return {
      logs: entry && offset === 0 && limit > 0 ? [entry] : [],
      total: entry ? 1 : 0,
    };
  }

  const [result, count] = await Promise.all([
    db.execute({
      sql: `SELECT * FROM api_logs
             WHERE request_id = ?
             ORDER BY created_at DESC, id
             LIMIT ? OFFSET ?`,
      args: [filter.value, limit, offset],
    }),
    db.execute({
      sql: `SELECT COUNT(*) AS count FROM api_logs WHERE request_id = ?`,
      args: [filter.value],
    }),
  ]);
  return {
    logs: result.rows.map(rowToEntry),
    total: Number(count.rows[0]?.count ?? 0),
  };
}

/**
 * The retained proxy calls in a window with one outcome, newest first: the
 * rows behind a count on the Health page (#353).
 *
 * Classified here with the same rule the count was (callOutcome), and in
 * memory for the reason the error inbox groups in memory: the class reads
 * the identifiers inside a failed response body, which no column holds. The
 * window is a range on idx_al_created_at. Studio's own connection test and
 * the seeded samples are left out, as they are from the counts.
 *
 * No LIMIT: the range and the table's own bound (pruneApiLogs) already cap
 * the read, and a fixed row limit would be smaller than what the table can
 * hold, because a call an open recording or a saved journey depends on is
 * exempt from the cap. Cutting the read short would drop retained calls
 * from the list and undercount it, and the Health page would then blame the
 * gap on pruning.
 *
 * The counts outlive the rows: this table keeps the newest MAX_LOGS calls and
 * the history keeps fourteen days, so a window can list fewer calls than it
 * counted. The Health page says so beside every link.
 */
async function healthMemberIds(
  db: Client,
  outcome: ApiOutcome | "all",
  range: TimeRange,
): Promise<string[]> {
  const result = await db.execute({
    sql: `SELECT id, status,
                 CASE WHEN status = 0 OR status >= 400
                      THEN response_body ELSE '' END AS response_body
            FROM api_logs
           WHERE created_at >= ? AND created_at < ?
             AND id NOT LIKE ? ${LIKE_ESCAPE}
             AND id NOT LIKE ? ${LIKE_ESCAPE}
           ORDER BY created_at DESC, id`,
    args: [
      range.from,
      range.to,
      likeStartsWith(MOCK_REQUEST_ID_PREFIX),
      likeStartsWith(CONNECTION_TEST_LOG_ID_PREFIX),
    ],
  });
  return result.rows
    .filter(
      (row) =>
        outcome === "all" ||
        callOutcome(Number(row.status), String(row.response_body ?? "")) ===
          outcome,
    )
    .map((row) => String(row.id));
}

/** Enough of a recorded call to list it beside the resource it named. */
export interface ApiLogSummary {
  id: string;
  method: string;
  path: string;
  status: number;
  target: string;
  requestId?: string;
  createdAt: string;
}

/**
 * The newest calls that named a resource id, for a panel beside that
 * resource's timeline.
 *
 * Selects seven columns and not the bodies: this list shows what was called
 * and when, and the two stored bodies are 30 KB of the row it would otherwise
 * read to print a path. The Requests page is where a body is read.
 */
export async function getApiLogSummariesForResource(
  resourceId: string,
  kind: ResourceKind,
  limit: number,
): Promise<ApiLogSummary[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT l.id, l.method, l.path, l.status, l.target, l.request_id,
                 l.created_at
            FROM api_log_resources r
            JOIN api_logs l ON l.id = r.log_id
           WHERE r.resource_id = ? AND r.resource_kind = ?
           ORDER BY r.created_at DESC, r.log_id
           LIMIT ?`,
    args: [resourceId, kind, limit],
  });
  return result.rows.map((row) => ({
    id: String(row.id),
    method: String(row.method),
    path: String(row.path),
    status: Number(row.status),
    target: String(row.target),
    ...(row.request_id ? { requestId: String(row.request_id) } : {}),
    createdAt: String(row.created_at),
  }));
}

/**
 * Every call a recording captured, oldest first: the order it happened in.
 *
 * The evidence half of a journey (#444). Oldest first because a journey is a
 * story and a story is told forwards — every other read here is newest-first
 * because it answers "what just happened". `id` breaks a tie for two calls
 * that share a millisecond, exactly as getApiLogPage does: it is Studio's own
 * row key, never PayPal's, and it is a tie-break rather than a claim that an
 * id means anything.
 *
 * Whole rows, bodies included: the projection reads a recorded body for the
 * amount, the order status and PayPal's own error name
 * (lib/journey-model.ts), so a narrower select would only send the caller
 * back for them. `limit` is the caller's ceiling on one journey's evidence,
 * over a table already capped at MAX_LOGS.
 *
 * Indexed by idx_al_session (session_id, created_at), so the filter and the
 * sort are one range scan rather than a scan of every recorded call.
 */
export async function getApiLogsForSession(
  recordingId: string,
  window: { limit: number },
): Promise<ApiLogEntry[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT * FROM api_logs
           WHERE session_id = ?
           ORDER BY created_at, id
           LIMIT ?`,
    args: [recordingId, window.limit],
  });
  return result.rows.map(rowToEntry);
}

/**
 * The explicit resource ids each of these calls named, keyed by log id.
 *
 * One query for the whole page rather than one per row, and bounded by it:
 * the caller passes the rows it is about to render (100 at most, the Requests
 * page's own limit) or, for the recurring-error inbox, the failed calls in
 * its window (ERROR_INBOX_WINDOW at most). A log id absent from the answer
 * named no resource this correlation covers, which the page says rather than
 * leaves blank.
 *
 * A plain object, not a Map: this crosses to a client component.
 */
export async function getResourceRefsForLogs(
  logIds: readonly string[],
): Promise<Record<string, ResourceRef[]>> {
  if (logIds.length === 0) return {};
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT log_id, resource_id, resource_kind, source
            FROM api_log_resources
           WHERE log_id IN (${logIds.map(() => "?").join(", ")})
           ORDER BY log_id, position`,
    args: [...logIds],
  });
  const byLog: Record<string, ResourceRef[]> = {};
  for (const row of result.rows) {
    const kind = String(row.resource_kind);
    const source = String(row.source);
    // A kind or a source this build does not know is a row written by a
    // later one. Skipped rather than coerced: a wrong kind on screen is a
    // claim about what a resource IS.
    if (!isResourceKind(kind) || !isResourceSource(source)) continue;
    const logId = String(row.log_id);
    const refs = byLog[logId] ?? [];
    refs.push({ id: String(row.resource_id), kind, source });
    byLog[logId] = refs;
  }
  return byLog;
}

// ─── Recurring errors ────────────────────────────────────────────────────────
//
// The inbox (#355) reads the whole retained window once and groups it in
// memory (lib/error-groups.ts). SQL cannot group here: the key includes the
// identifiers inside each failed response body and the endpoint with its id
// position folded, neither of which is a column. The read is bounded by
// ERROR_INBOX_WINDOW and selects no request headers or request bodies, and a
// response body only for a call that failed.

/**
 * How many of the newest calls the inbox reads: the table's own cap, which
 * is the "last 500 kept" the Requests page footer states. A saved journey can
 * hold older calls past the cap (pruneApiLogs); those are the journey's
 * evidence and stay out of the inbox's window.
 */
export const ERROR_INBOX_WINDOW = MAX_LOGS;

/**
 * The recurring-error inbox, computed once per request: the inbox page and a
 * Requests page filtered to one group both read it, and React's request
 * cache stops the second read (the house rule on per-request dedupe).
 */
export const getErrorInbox = cache(async (): Promise<ErrorInbox> => {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT id, method, path, status, target, debug_id, created_at,
                 CASE WHEN status = 0 OR status >= 400
                      THEN response_body ELSE '' END AS response_body
            FROM api_logs
           ORDER BY created_at DESC, id
           LIMIT ?`,
    args: [ERROR_INBOX_WINDOW],
  });
  const failedIds = result.rows
    .filter((row) => isFailedStatus(Number(row.status)))
    .map((row) => String(row.id));
  const refs = await getResourceRefsForLogs(failedIds);
  return groupFailures(
    result.rows.map((row) => {
      const id = String(row.id);
      return {
        id,
        method: String(row.method),
        path: String(row.path),
        status: Number(row.status),
        target: String(row.target),
        ...(row.debug_id ? { debugId: String(row.debug_id) } : {}),
        createdAt: String(row.created_at),
        responseBody: String(row.response_body ?? ""),
        resourceRefs: refs[id] ?? [],
      };
    }),
  );
});

/** One group by the handle the inbox gave it, or undefined once it is gone. */
export async function getErrorGroup(
  groupId: string,
): Promise<ErrorGroup | undefined> {
  return (await getErrorInbox()).groups.find((group) => group.id === groupId);
}

/**
 * The log ids one error group counted, newest first. Empty for a handle that
 * names no group in the current window: it aged out, or never existed.
 */
export async function errorGroupMemberIds(groupId: string): Promise<string[]> {
  const group = await getErrorGroup(groupId);
  return group ? group.members.map((member) => member.id) : [];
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
