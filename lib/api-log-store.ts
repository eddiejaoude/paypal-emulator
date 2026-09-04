import "server-only";

import type { Client, Row } from "@libsql/client";
import { getDb } from "./db";
import { parseJson } from "./row-parse";
import { LIKE_ESCAPE, likeStartsWith } from "./sql-like";
import { MOCK_REQUEST_ID_PREFIX } from "./sample-ids";

/**
 * Recorded API requests — everything that flows through the /api/paypal
 * recording proxy. Request headers arrive with credential values already
 * masked, bodies are put through redactForStorage() (below) and truncated
 * at ingest, and only the most recent MAX_LOGS rows are kept.
 */

export interface ApiLogEntry {
  id: string;
  method: string;
  /** Path + query string, e.g. "/v2/checkout/orders?page=1". */
  path: string;
  status: number;
  durationMs: number;
  /** Where the request was forwarded: emulator | sandbox | live. */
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

export async function countApiLogs(): Promise<number> {
  const db = await getDb();
  const result = await db.execute(`SELECT COUNT(*) AS count FROM api_logs`);
  return Number(result.rows[0]?.count ?? 0);
}

// ─── Redaction ───────────────────────────────────────────────────────────────

/** What a masked credential looks like — the same mark the headers use. */
const MASK = "••••••••";

/**
 * Keys whose value is a credential wherever it turns up in a recorded body.
 * `number` is deliberately absent: it is only a secret inside a card object
 * (payment_source.card.number), and masking every `number` would gut the log.
 */
const SECRET_KEYS: Record<string, true> = {
  access_token: true,
  refresh_token: true,
  id_token: true,
  client_secret: true,
  password: true,
  security_code: true,
  authorization: true,
};

/**
 * The OAuth token response is credentials by definition, so it gets an
 * ALLOW-list instead: anything PayPal adds to it later is masked by default.
 * These are the fields worth seeing — what kind of token, how long it lasts,
 * what it can do, and why the exchange failed when it did.
 */
const TOKEN_RESPONSE_VISIBLE_KEYS: Record<string, true> = {
  token_type: true,
  expires_in: true,
  scope: true,
  app_id: true,
  nonce: true,
  error: true,
  error_description: true,
};

/**
 * A credential key, in context. The `card` guard is the whole reason this is
 * a function and not a lookup: `number` is a secret under payment_source.card
 * and ordinary data anywhere else.
 */
function isSecretKey(key: string, parentKey: string | null): boolean {
  const name = key.toLowerCase();
  if (SECRET_KEYS[name]) return true;
  return name === "number" && parentKey?.toLowerCase() === "card";
}

/** Recursively replace credential-bearing values, leaving the shape intact. */
function maskJsonValue(value: unknown, parentKey: string | null): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => maskJsonValue(item, parentKey));
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(
      value as Record<string, unknown>,
    )) {
      out[key] = isSecretKey(key, parentKey) ? MASK : maskJsonValue(child, key);
    }
    return out;
  }
  return value;
}

/**
 * `a=1&client_secret=shh` → `a=1&client_secret=••••••••`. Split by hand
 * rather than through URLSearchParams so every untouched pair keeps the exact
 * bytes the caller sent — Copy-as-curl replays this body.
 */
function maskFormBody(body: string): string {
  return body
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq === -1) return pair;
      const key = pair.slice(0, eq);
      return isSecretKey(key, null) ? `${key}=${MASK}` : pair;
    })
    .join("&");
}

/** `"access_token": "abc"` in text no parser claimed (truncated, mixed). */
const SECRET_JSON_PAIR =
  /("(?:access_token|refresh_token|id_token|client_secret|password|security_code)"\s*:\s*)"[^"]*"/gi;

/** `Authorization: Bearer abc` / `authorization=Basic abc` anywhere in text. */
const AUTH_CREDENTIAL = /(authorization"?\s*[:=]\s*"?)([\w-]+ +)?[^"'\s&,}]+/gi;

/**
 * Last line of defence for bodies no parser claimed — a truncated JSON, one
 * part of a multipart, a payload echoing headers back. Idempotent: run over
 * an already-masked body it changes nothing.
 */
function maskLooseText(text: string): string {
  return text
    .replace(SECRET_JSON_PAIR, `$1"${MASK}"`)
    .replace(
      AUTH_CREDENTIAL,
      (match: string, prefix: string, scheme?: string) =>
        match.includes(MASK) ? match : `${prefix}${scheme ?? ""}${MASK}`,
    );
}

function maskBody(body: string, tokenResponse: boolean): string {
  if (!body) return body;

  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    // Not JSON — the form and free-text paths below handle it.
  }
  if (typeof parsed === "object" && parsed !== null) {
    if (tokenResponse && !Array.isArray(parsed)) {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(
        parsed as Record<string, unknown>,
      )) {
        out[key] = TOKEN_RESPONSE_VISIBLE_KEYS[key.toLowerCase()]
          ? maskJsonValue(child, key)
          : MASK;
      }
      return JSON.stringify(out);
    }
    return JSON.stringify(maskJsonValue(parsed, null));
  }

  // A placeholder the proxy wrote for a body it did not decode ("<binary …>")
  // holds no credentials and must survive verbatim.
  if (body.startsWith("<")) return body;
  return maskLooseText(body.includes("=") ? maskFormBody(body) : body);
}

/**
 * Strip credentials out of a recorded exchange BEFORE it is stored — the one
 * home for that rule, so the proxy, the Requests page and Copy-as-curl all
 * see the same masked bytes.
 *
 * Masked in both bodies, on every path, JSON or form-encoded: access_token,
 * refresh_token, id_token, client_secret, password, security_code,
 * payment_source.card.number, and any Authorization value. The response to
 * POST /v1/oauth2/token is masked by allow-list instead — only token_type,
 * expires_in, scope, app_id, nonce and the OAuth error fields survive it.
 */
export function redactForStorage(entry: {
  /** Path as recorded, leading slash and query string optional. */
  path: string;
  requestBody: string;
  responseBody: string;
}): { requestBody: string; responseBody: string } {
  const tokenExchange =
    entry.path.replace(/^\//, "").split("?")[0] === "v1/oauth2/token";
  return {
    requestBody: maskBody(entry.requestBody, false),
    responseBody: maskBody(entry.responseBody, tokenExchange),
  };
}
