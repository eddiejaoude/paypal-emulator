import "server-only";

import type { Client, InValue, Row } from "@libsql/client";
import { cache } from "react";
import { getDb, REQUESTS_SEEN_KEY } from "./db";
import { nowIso } from "@/lib/now";
import { parseJson } from "./row-parse";
import { LIKE_ESCAPE, likeContains, likeStartsWith } from "./sql-like";
import {
  SINCE_WINDOWS_MS,
  type ApiLogFilter,
  type StatusFilter,
  apiHealthFilter,
} from "./request-filters";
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
import { parseRecordedOrigin, type RecordedOrigin } from "./proxy-headers";
import { isCredentialKind, type CredentialKind } from "./setup-credentials";
import type { AuthAssertionClaims } from "./redact";

/**
 * Recorded API requests — everything that flows through the /api/paypal
 * recording proxy, plus the writes MCP tools and dashboard actions send
 * themselves (lib/api-log-record.ts, the one recorder both use). Request
 * headers arrive with credential values already masked, bodies are put
 * through redactForStorage() (lib/redact.ts) and truncated at ingest, and
 * only the most recent MAX_LOGS rows are kept.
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
   * proxy resolved it (#444). PayPal Emulator's own id: it names a row in `journeys`
   * and is never sent to PayPal.
   *
   * Absent means the call was recorded outside any recording session, which
   * is the honest answer and never a placeholder — a journey is built from
   * the calls its session captured, so a stand-in value here would hand a
   * journey evidence it never recorded.
   */
  sessionId?: string;
  /**
   * The API Explorer test scenario this call was sent under
   * (lib/sandbox-scenarios.ts, #351). PayPal Emulator's own id, never sent to PayPal.
   * Absent means none was selected: a scenario is never inferred from the
   * values a body carries.
   */
  scenarioId?: string;
  /**
   * Which sender inside PayPal Emulator made this call: from its
   * `x-paypal-emulator-origin` header through the proxy (lib/proxy-headers.ts,
   * #1052), or `mcp` / `dashboard` for a write an MCP tool or a dashboard
   * action sent itself, recorded in-process (lib/api-log-record.ts, #1239).
   * Absent means the developer's app sent it, and so does a row recorded
   * before the column existed: the readers that mean "your app" count
   * exactly the absent ones. `unlisted` is a stored value this build does
   * not know (a later build's sender), still PayPal Emulator's
   * (parseRecordedOrigin).
   */
  origin?: RecordedOrigin;
  /**
   * What kind of client id the developer's app sent on this token exchange
   * (lib/setup-credentials.ts `classifyClientId`, #1192): never the id
   * itself and never the secret. Set by the proxy only on `POST
   * /v1/oauth2/token` with no `origin` and a Basic header that parses.
   * Absent on every other row and on a row recorded before the column
   * existed: neither can be classified after the fact, because the stored
   * Authorization value is masked (lib/db.ts).
   */
  credentialKind?: CredentialKind;
  /**
   * The caller's `User-Agent`, masked and cut (redactUserAgent in
   * lib/redact.ts, #1243). Absent when none was sent, on a row PayPal
   * Emulator sent itself, and on a row recorded before the column existed.
   */
  userAgent?: string;
  /**
   * The named claims of the caller's `PayPal-Auth-Assertion`
   * (readAuthAssertion in lib/redact.ts, #1243), never the token. A column
   * of its own rather than a request header, because requestHeaders feeds
   * Replay, Copy as curl and the exports, and the proxy drops this header.
   */
  authAssertion?: AuthAssertionClaims;
  /** Redacted, interesting-only request headers. */
  requestHeaders: Record<string, string>;
  /**
   * The answer's headers the proxy records (RECORDED_RESPONSE_HEADERS in
   * lib/proxy-headers.ts, #1220), lowercased. Two different absences:
   * `undefined` is "not recorded" (a row from before the column existed, or
   * a writer that never saw the answer's headers), and `{}` is "recorded,
   * and none of the listed headers were sent".
   */
  responseHeaders?: Record<string, string>;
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
    // NULL stays undefined: "not recorded" is not "none were sent".
    ...(row.response_headers == null
      ? {}
      : {
          responseHeaders: parseJson<Record<string, string>>(
            row.response_headers,
            {},
          ),
        }),
    requestBody: String(row.request_body),
    responseBody: String(row.response_body),
    createdAt: String(row.created_at),
    ...(row.session_id ? { sessionId: String(row.session_id) } : {}),
    ...(row.scenario_id ? { scenarioId: String(row.scenario_id) } : {}),
    ...withOrigin(row.origin),
    ...(isCredentialKind(row.credential_kind)
      ? { credentialKind: row.credential_kind }
      : {}),
    ...(row.user_agent ? { userAgent: String(row.user_agent) } : {}),
    ...withAuthAssertion(row.auth_assertion),
  };
}

/**
 * The stored origin as a spreadable field. A value this build does not know
 * (written by a later one) reads back as `unlisted` rather than as absent,
 * because absent is the developer's app: the SQL readers below already treat
 * any stored value as PayPal Emulator's, and the in-memory readers (the error inbox,
 * the request detail) must draw the same line.
 */
function withOrigin(value: unknown): { origin?: RecordedOrigin } {
  const origin = parseRecordedOrigin(value);
  return origin ? { origin } : {};
}

/**
 * The stored assertion claims as a spreadable field. The column is written
 * only by this module from readAuthAssertion's answer, so a value that does
 * not parse back to an object is a damaged row and reads as absent rather
 * than as an assertion it no longer proves.
 */
function withAuthAssertion(value: unknown): {
  authAssertion?: AuthAssertionClaims;
} {
  if (typeof value !== "string" || !value) return {};
  const parsed = parseJson<unknown>(value, null);
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? { authAssertion: parsed as AuthAssertionClaims }
    : {};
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
             request_id, session_id, scenario_id, origin, response_headers,
             credential_kind, user_agent, auth_assertion)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        entry.scenarioId ?? null,
        entry.origin ?? null,
        entry.responseHeaders ? JSON.stringify(entry.responseHeaders) : null,
        entry.credentialKind ?? null,
        entry.userAgent ?? null,
        entry.authAssertion ? JSON.stringify(entry.authAssertion) : null,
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
 * i.e. on every request the developer's app proxied through PayPal Emulator, to drop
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

// ─── Search, filters and correlation ─────────────────────────────────────────
//
// One filtered read (getApiLogPage), paginated on the server because a
// filtered list is still a list (issue #283 item 14), and asked of every
// retained row rather than of the page on screen (#354). Every filter the
// Requests page offers composes into one WHERE clause, ANDed.
//
// The indexes behind it, each named by the predicate it serves:
//
//   • resource id — idx_alr_resource_kind
//     (resource_id, resource_kind, created_at DESC) answers the `IN`
//     subquery without touching api_logs, and the log rows are then read by
//     primary key;
//   • PayPal-Request-Id — idx_al_request_id (request_id). A handful of rows
//     share an id: an attempt and its retries;
//   • debug id — idx_al_debug_id (debug_id), for the same reason: the value
//     is one call's, so the equality is the selective half;
//   • PayPal Emulator log id — api_logs' primary key, for the exact row a workflow
//     run linked from `x-paypal-emulator-log-id` (#361);
//   • time window — idx_al_created_at (created_at DESC), a range scan that
//     already runs newest first, so only the id tie-break is sorted.
//
// EXPLAIN QUERY PLAN confirms each (see #354): the id lookups SEARCH their
// index and sort the handful of matches in a temporary b-tree.
//
// Deliberately NOT indexed: method, target, status and origin have three to
// nine values each over a table capped at MAX_LOGS rows, so an index on any
// of them would select a large share of the table and SQLite would rightly
// scan instead. The free-text search, the endpoint match and the error code
// are substring and JSON predicates no b-tree can answer; they are bounded by
// the same cap.
//
// Two filters have no column at all, and are resolved to primary keys before
// the WHERE is built:
//
//   • the error group (#355): its handle is a hash of the group's key, so it
//     is resolved from getErrorInbox, the same request-cached read of the
//     ERROR_INBOX_WINDOW newest rows the inbox page renders
//     (errorGroupMemberIds). The page that counted a group and the page that
//     lists it therefore read the same rows;
//   • the health count (#353): a range on idx_al_created_at, then classified
//     in memory by the rule the count used, because the class reads
//     identifiers inside a failed body (healthMemberIds).
//
// Each enters the WHERE as `id IN (...)`, so the other filters narrow a group
// or a count like any other list.
//
// A second read sits beside this one and is deliberately not one of its
// filters: the calls one recording session captured (getApiLogsForSession,
// #444). It answers with the whole window a journey is projected from rather
// than a page of it, and idx_al_session (session_id, created_at) covers both
// its filter and its order.

export interface ApiLogPage {
  logs: ApiLogEntry[];
  /** Matches in the whole table, not on this page — the pager needs it. */
  total: number;
}

/** The SQL for each status group (lib/request-filters.ts). */
const STATUS_SQL: Record<StatusFilter, string> = {
  // Status 0 is a call that got no answer at all (the proxy's own record of
  // a network failure), and it failed as surely as a 500 did.
  failed: "(status >= 400 OR status = 0)",
  "2xx": "(status BETWEEN 200 AND 299)",
  "3xx": "(status BETWEEN 300 AND 399)",
  "4xx": "(status BETWEEN 400 AND 499)",
  "5xx": "(status BETWEEN 500 AND 599)",
  network: "(status = 0)",
};

/**
 * PayPal's error identifier, looked for where explainPayPalError
 * (lib/paypal-errors.ts) reads it: any `details[].issue`, the top-level
 * `name`, and the OAuth `error`.
 *
 * Every JSON function sits inside the CASE, because a stored body is not
 * always JSON (an HTML error page, or one truncated at 20 KB mid-string) and
 * json_extract raises on malformed input rather than answering NULL. CASE is
 * the one construct SQLite promises to evaluate lazily, so json_valid runs
 * first; the LIKE in front of it skips the parse for every body that does
 * not even contain the text. The same guard sits on each `details` entry,
 * because `details` is only an array of objects when PayPal says so.
 */
const ERROR_CODE_SQL = `(CASE WHEN response_body LIKE ? ${LIKE_ESCAPE}
                              AND json_valid(response_body)
  THEN json_extract(response_body, '$.name') = ? COLLATE NOCASE
    OR json_extract(response_body, '$.error') = ? COLLATE NOCASE
    OR EXISTS (SELECT 1 FROM json_each(response_body, '$.details') AS d
                WHERE CASE WHEN d.type = 'object'
                           THEN json_extract(d.value, '$.issue') END
                      = ? COLLATE NOCASE)
  ELSE 0 END)`;

/**
 * The calls the developer's own app made, as one predicate with its args:
 * no `origin` (no sender inside PayPal Emulator named itself, #1052), not a
 * seeded sample (MOCK_REQUEST_ID_PREFIX), and not PayPal Emulator's
 * credential test (CONNECTION_TEST_LOG_ID_PREFIX).
 *
 * One definition for the readers that mean "your app": Health's API counts
 * and the rows behind them (healthMemberIds), the Overview's Connect your
 * app tick (hasDeveloperProxyCall) and the Requests page's "Sent by: Your
 * app" filter (filterWhere, #1249). Written once so the three cannot drift
 * into answering the same question differently.
 *
 * One deliberate exception: latestDeveloperTokenExchange (the credential
 * hint, #1192) reads `origin IS NULL` on its own. Its `credential_kind IS
 * NOT NULL` already rules out the seeded samples and the credential test,
 * which are recorded without a kind (lib/sample-requests.ts,
 * lib/credential-exchange.ts), so this predicate would add nothing there.
 */
const APP_CALL_SQL = `(id NOT LIKE ? ${LIKE_ESCAPE}
                      AND id NOT LIKE ? ${LIKE_ESCAPE}
                      AND origin IS NULL)`;
const APP_CALL_ARGS: readonly InValue[] = [
  likeStartsWith(MOCK_REQUEST_ID_PREFIX),
  likeStartsWith(CONNECTION_TEST_LOG_ID_PREFIX),
];

/**
 * The WHERE clause for one filter, as of `now`. Every key present adds one
 * predicate and the predicates are ANDed, so the clause for `{}` is empty and
 * matches every row.
 *
 * A present value is applied as written, empty string included: the page's
 * parser (parseApiLogFilter) is what decides a blank parameter is no filter,
 * and a store that silently dropped a blank value would answer an id lookup
 * with the whole table.
 *
 * `members` is what `filter.errorGroup` and the health count resolved to
 * (errorGroupMemberIds, healthMemberIds), one id list each, passed in
 * because those lookups are reads and this function is not. The caller
 * answers an empty list itself: `id IN ()` is not SQL.
 */
function filterWhere(
  filter: ApiLogFilter,
  now: string,
  members: readonly (readonly string[])[],
): { sql: string; args: InValue[] } {
  const clauses: string[] = [];
  const args: InValue[] = [];
  if (filter.q !== undefined) {
    // Case-insensitive for ASCII, which is LIKE's default in SQLite. The
    // bodies are stored redacted (lib/redact.ts), so a masked credential is
    // not in the column for this to match, and the request headers, which
    // are where an Authorization mask lives, are not searched at all.
    const pattern = likeContains(filter.q);
    const columns = [
      "path",
      "request_body",
      "response_body",
      "debug_id",
      "request_id",
    ];
    clauses.push(
      `(${columns.map((column) => `${column} LIKE ? ${LIKE_ESCAPE}`).join(" OR ")})`,
    );
    args.push(...columns.map(() => pattern));
  }
  if (filter.method !== undefined) {
    clauses.push("method = ?");
    args.push(filter.method);
  }
  if (filter.status !== undefined) clauses.push(STATUS_SQL[filter.status]);
  if (filter.target !== undefined) {
    clauses.push("target = ?");
    args.push(filter.target);
  }
  if (filter.origin === "app") {
    clauses.push(APP_CALL_SQL);
    args.push(...APP_CALL_ARGS);
  } else if (filter.origin !== undefined) {
    // An exact match, so a stored value this build does not know (read back
    // as `unlisted`) is under no sender, and never under "Your app" either.
    clauses.push("origin = ?");
    args.push(filter.origin);
  }
  if (filter.endpoint !== undefined) {
    clauses.push(`path LIKE ? ${LIKE_ESCAPE}`);
    args.push(likeContains(filter.endpoint));
  }
  if (filter.errorCode !== undefined) {
    clauses.push(ERROR_CODE_SQL);
    args.push(
      likeContains(filter.errorCode),
      filter.errorCode,
      filter.errorCode,
      filter.errorCode,
    );
  }
  if (filter.debugId !== undefined) {
    clauses.push("debug_id = ?");
    args.push(filter.debugId);
  }
  if (filter.resource !== undefined) {
    // One row per (log, resource id) is api_log_resources' primary key, so
    // the subquery names each call at most once. The kind narrows it the way
    // a timeline needs: an id string is only unique within a kind, and a
    // reporting row's transaction id can equal an order id (#283, #356).
    clauses.push(
      `id IN (SELECT log_id FROM api_log_resources
               WHERE resource_id = ?${filter.kind ? " AND resource_kind = ?" : ""})`,
    );
    args.push(filter.resource, ...(filter.kind ? [filter.kind] : []));
  }
  if (filter.requestId !== undefined) {
    clauses.push("request_id = ?");
    args.push(filter.requestId);
  }
  if (filter.log !== undefined) {
    clauses.push("id = ?");
    args.push(filter.log);
  }
  for (const ids of members) {
    clauses.push(`id IN (${ids.map(() => "?").join(", ")})`);
    args.push(...ids);
  }
  if (filter.since !== undefined) {
    clauses.push("created_at >= ?");
    args.push(
      new Date(Date.parse(now) - SINCE_WINDOWS_MS[filter.since]).toISOString(),
    );
  }
  return {
    sql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    args,
  };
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
 * One page of the calls that match a filter, newest first, with the total.
 *
 * Every match is returned, page by page: several calls naming one resource is
 * the normal case (a create, a failed capture, the capture that worked), and
 * so is several calls sharing one PayPal-Request-Id (an attempt and its
 * retry). A lookup that answered with THE call for an id would be picking one
 * row and calling it the answer.
 *
 * The log id after the timestamp is a tie-break so paging is stable when two
 * calls share a millisecond, not a claim that the id means anything: it is
 * PayPal Emulator's own row key (`req-<ms>-<random>`), never PayPal's.
 */
export async function getApiLogPage(
  filter: ApiLogFilter,
  window: { limit: number; offset: number },
): Promise<ApiLogPage> {
  const db = await getDb();
  // An error group and a health count are resolved to the calls they counted
  // before the WHERE is built: neither is a column. One that matches nothing
  // (a group aged out, a handle from another PayPal Emulator, a window pruned away)
  // matches nothing whatever else is filtered on.
  const health = apiHealthFilter(filter);
  const [groupMembers, healthMembers] = await Promise.all([
    filter.errorGroup === undefined
      ? undefined
      : errorGroupMemberIds(filter.errorGroup),
    health === undefined
      ? undefined
      : healthMemberIds(db, health.outcome, health.range),
  ]);
  const members = [groupMembers, healthMembers].filter(
    (ids) => ids !== undefined,
  );
  if (members.some((ids) => ids.length === 0)) return { logs: [], total: 0 };
  const where = filterWhere(filter, nowIso(), members);
  const [result, count] = await Promise.all([
    db.execute({
      sql: `SELECT * FROM api_logs ${where.sql}
             ORDER BY created_at DESC, id
             LIMIT ? OFFSET ?`,
      args: [...where.args, window.limit, window.offset],
    }),
    db.execute({
      sql: `SELECT COUNT(*) AS count FROM api_logs ${where.sql}`,
      args: where.args,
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
 * window is a range on idx_al_created_at. PayPal Emulator's own connection test, the
 * seeded samples and every call a sender inside PayPal Emulator made (`origin`, set
 * from `x-paypal-emulator-origin`, #1052) are left out, as they are from the counts:
 * the proxy records no health sample for a call that carries an origin.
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
             AND ${APP_CALL_SQL}
           ORDER BY created_at DESC, id`,
    args: [range.from, range.to, ...APP_CALL_ARGS],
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

/**
 * Whether any retained call reached the recording proxy from the developer's
 * side: the first-session card's "Connect your app" tick on the Overview
 * (#1027).
 *
 * Three kinds of row are left out the way the Health counts leave them out
 * (healthMemberIds above): the seeded samples; PayPal Emulator's own credential test,
 * which writes a row of its own without the developer's app sending
 * anything; and a call a sender inside PayPal Emulator made through the proxy (the API
 * Explorer, a replay, a workflow run, a Test Lab scenario, the example
 * store), which the proxy recorded with its `origin` (#1052), or without it
 * (an MCP tool's or a dashboard action's write, recorded in-process with
 * `mcp` or `dashboard`, #1239). A fourth is
 * left out because the developer already said where it came from: a call
 * stamped with a recording opened for the example store or a Test Lab
 * scenario. Those recordings say outright that no request comes from the
 * developer's application (SOURCES in lib/journey-model.ts), so a call they
 * captured cannot tick "your app". A row recorded before the origin column
 * existed is NULL there, so it counts exactly as it did before.
 *
 * Raw SQL against `journeys` for the reason pruneApiLogs gives: the journey
 * store reads this module, so importing it back would be a cycle. `LIMIT 1`
 * on an existence check: the answer is one row or none.
 */
export async function hasDeveloperProxyCall(): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT 1 FROM api_logs
           WHERE ${APP_CALL_SQL}
             AND (session_id IS NULL
                  OR session_id NOT IN (SELECT recording_id FROM journeys
                                         WHERE source <> 'app'))
           LIMIT 1`,
    args: [...APP_CALL_ARGS],
  });
  return result.rows.length > 0;
}

/** The newest token exchange the developer's app sent, as the hint reads it. */
export interface DeveloperTokenExchange {
  id: string;
  target: string;
  credentialKind: CredentialKind;
  createdAt: string;
}

/**
 * The newest token exchange the developer's app sent through the proxy with
 * a classified client id (#1192), or null when there is none in the
 * retained window. A row PayPal Emulator sent itself carries an `origin`
 * and no stamp, and both are asked for anyway so the rule reads here. A
 * stored kind this build does not know reads as none: the hint has nothing
 * true to say about it.
 */
export async function latestDeveloperTokenExchange(): Promise<DeveloperTokenExchange | null> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT id, target, credential_kind, created_at FROM api_logs
      WHERE credential_kind IS NOT NULL AND origin IS NULL
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
  );
  const row = result.rows[0];
  if (!row || !isCredentialKind(row.credential_kind)) return null;
  return {
    id: String(row.id),
    target: String(row.target),
    credentialKind: row.credential_kind,
    createdAt: String(row.created_at),
  };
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
  return result.rows.map(rowToSummary);
}

/** One stored summary row, as both summary reads select it. */
function rowToSummary(row: Row): ApiLogSummary {
  return {
    id: String(row.id),
    method: String(row.method),
    path: String(row.path),
    status: Number(row.status),
    target: String(row.target),
    ...(row.request_id ? { requestId: String(row.request_id) } : {}),
    createdAt: String(row.created_at),
  };
}

/**
 * The newest calls that named ANY of several resources, each call once, and
 * how many such calls there are: the customer page's Logs tab (#1223), where
 * a customer is the orders and subscriptions grouped under one email and no
 * single id names them all.
 *
 * Each ref is an id AND its kind, the pair api_log_resources is keyed by,
 * for the reason getApiLogSummariesForResource gives: an id string is only
 * unique within a kind. A call naming two of the refs (a capture naming its
 * order and the subscription it billed) is listed and counted once.
 */
export async function getApiLogSummariesForResources(
  refs: readonly { id: string; kind: ResourceKind }[],
  limit: number,
): Promise<{ calls: ApiLogSummary[]; total: number }> {
  if (refs.length === 0) return { calls: [], total: 0 };
  const pairs = refs.map(() => "(?, ?)").join(", ");
  const pairArgs = refs.flatMap((ref) => [ref.id, ref.kind]);
  const named = `SELECT log_id FROM api_log_resources
                  WHERE (resource_id, resource_kind) IN (VALUES ${pairs})`;
  const db = await getDb();
  const [result, count] = await Promise.all([
    db.execute({
      sql: `SELECT id, method, path, status, target, request_id, created_at
              FROM api_logs
             WHERE id IN (${named})
             ORDER BY created_at DESC, id
             LIMIT ?`,
      args: [...pairArgs, limit],
    }),
    db.execute({
      sql: `SELECT COUNT(DISTINCT log_id) AS count FROM (${named})`,
      args: pairArgs,
    }),
  ]);
  return {
    calls: result.rows.map(rowToSummary),
    total: Number(count.rows[0]?.count ?? 0),
  };
}

/** A recorded successful read your app made, with the body it received. */
export interface RecordedRead {
  id: string;
  responseBody: string;
  createdAt: string;
}

/**
 * The newest successful `GET <path>` your app made for a resource, with its
 * stored response body, or null when it made none: what an object page
 * shows as "the resource as your app receives it" when PayPal Emulator is
 * pointed at PayPal's sandbox and must not call PayPal to render (#1218).
 *
 * Your app's calls only (APP_CALL_SQL): a read the API Explorer, an MCP
 * tool or a workflow sent is PayPal Emulator's, and labeling its answer as
 * the app's would claim a call the app never made.
 *
 * `path` is the exact path the read addresses, with or without a query
 * string after it (`?fields=…`), so a call to a sub-resource such as
 * `…/transactions` is never taken for a read of the resource itself.
 * Narrowed through api_log_resources first, the indexed half
 * (idx_alr_resource_kind), so only the calls that named the id are read.
 * Only a 2xx answer is the resource: a 404 body is an error object.
 */
export async function getLatestRecordedRead(
  resourceId: string,
  kind: ResourceKind,
  path: string,
): Promise<RecordedRead | null> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT l.id, l.response_body, l.created_at
            FROM api_log_resources r
            JOIN api_logs l ON l.id = r.log_id
           WHERE r.resource_id = ? AND r.resource_kind = ?
             AND l.method = 'GET' AND l.status BETWEEN 200 AND 299
             AND (l.path = ? OR l.path LIKE ? ${LIKE_ESCAPE})
             AND ${APP_CALL_SQL}
           ORDER BY l.created_at DESC, l.id DESC
           LIMIT 1`,
    args: [
      resourceId,
      kind,
      path,
      likeStartsWith(`${path}?`),
      ...APP_CALL_ARGS,
    ],
  });
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    responseBody: String(row.response_body),
    createdAt: String(row.created_at),
  };
}

/**
 * Every call a recording captured, oldest first: the order it happened in.
 *
 * The evidence half of a journey (#444). Oldest first because a journey is a
 * story and a story is told forwards — every other read here is newest-first
 * because it answers "what just happened". `id` breaks a tie for two calls
 * that share a millisecond, exactly as getApiLogPage does: it is PayPal Emulator's own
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
    sql: `SELECT id, method, path, status, target, debug_id, created_at, origin,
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
        ...withOrigin(row.origin),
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
 * pulling the whole log and filtering in JS: a recorded exchange is rare (a
 * cached token lasts up to nine hours, and Health's live auth check writes
 * no row, lib/paypal.ts `apiAuthCheck`) while ordinary calls happen
 * constantly, so the rows wanted here are a sliver of a 500-row table.
 *
 * Equality, or the path followed by its query string: the proxy stores the
 * path with its query string, and PayPal's own examples append none, but a
 * client that does must still show up in its own inspector. A bare prefix
 * match is not enough, because `/v1/oauth2/token/terminate` starts with the
 * exchange's path and ends a token rather than issuing one (#1024).
 */
export async function getTokenExchangeLogs(
  limit: number,
): Promise<ApiLogEntry[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT * FROM api_logs
           WHERE method = 'POST'
             AND (path = ? OR path LIKE ? ${LIKE_ESCAPE})
           ORDER BY created_at DESC LIMIT ?`,
    args: [
      TOKEN_EXCHANGE_PATH,
      likeStartsWith(`${TOKEN_EXCHANGE_PATH}?`),
      limit,
    ],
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
    sql: `SELECT value FROM paypal_emulator_config WHERE key = ? LIMIT 1`,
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
    sql: `INSERT INTO paypal_emulator_config (key, value) VALUES (?, ?)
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
 * first paint and /api/paypal-emulator/activity's refresh — cannot ask the question
 * two different ways.
 */
export async function getUnseenRequestCount(): Promise<number> {
  return countApiLogsSince(await getRequestsSeenAt());
}
