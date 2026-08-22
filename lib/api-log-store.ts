import "server-only";

import type { Row } from "@libsql/client";
import { getDb } from "./db";

/**
 * Recorded API requests — everything that flows through the /api/paypal
 * recording proxy. Authorization values are redacted BEFORE reaching this
 * store, bodies are truncated at ingest, and only the most recent
 * MAX_LOGS rows are kept.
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

const MAX_LOGS = 500;

function rowToEntry(row: Row): ApiLogEntry {
  return {
    id: String(row.id),
    method: String(row.method),
    path: String(row.path),
    status: Number(row.status),
    durationMs: Number(row.duration_ms),
    target: String(row.target),
    debugId: row.debug_id ? String(row.debug_id) : undefined,
    requestHeaders: JSON.parse(String(row.request_headers)) as Record<
      string,
      string
    >,
    requestBody: String(row.request_body),
    responseBody: String(row.response_body),
    createdAt: String(row.created_at),
  };
}

/**
 * Delete the seeded sample requests (MOCK-REQ-*) — and ONLY those. Requests
 * the developer's own app genuinely made against the emulator are real
 * recordings and survive both a sample reload and the first real sync.
 */
export async function clearSampleApiLogs(): Promise<void> {
  const db = await getDb();
  await db.execute(`DELETE FROM api_logs WHERE id LIKE 'MOCK-REQ-%'`);
}

export async function addApiLog(entry: ApiLogEntry): Promise<void> {
  const db = await getDb();
  await db.execute({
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
  });
  // Bounded: a debug log, not an archive.
  await db.execute({
    sql: `DELETE FROM api_logs WHERE id NOT IN
            (SELECT id FROM api_logs ORDER BY created_at DESC LIMIT ?)`,
    args: [MAX_LOGS],
  });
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
