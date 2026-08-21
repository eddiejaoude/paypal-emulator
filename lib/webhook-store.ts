import "server-only";

import type { Row } from "@libsql/client";
import { db, ensureSchema } from "./db";

/**
 * Webhook event store — backed by .studio/events.db (SQLite via libsql).
 *
 * All functions are async. Data survives server restarts.
 * Max 200 events returned per query — sufficient for local dev use.
 */

export interface ForwardAttempt {
  timestamp: string;
  targetUrl: string;
  /** HTTP status from the developer's app. null = network error or timeout. */
  status: number | null;
  latencyMs: number;
  error?: string;
}

/**
 * Signature verification result for a received event:
 *   verified   — PayPal's verify-webhook-signature API returned SUCCESS
 *   failed     — the API returned FAILURE: treat the payload as untrusted
 *   unverified — could not verify (offline, no credentials, tunnel webhook id
 *                unknown, or the verification call itself errored)
 */
export type EventVerification =
  | "verified"
  | "failed"
  | "unverified"
  /** Fetched from PayPal's webhook-events API (pull mode) — authentic by
   * provenance, but there was no delivery to signature-check. */
  | "polled";

export interface ReceivedEvent {
  /** PayPal-Transmission-Id header — unique per delivery attempt. */
  id: string;
  /** e.g. CHECKOUT.ORDER.COMPLETED */
  type: string;
  receivedAt: string;
  headers: Record<string, string>;
  rawBody: string;
  /** Whether Studio successfully forwarded this to STUDIO_FORWARD_URL. */
  forwarded: boolean;
  /** One entry per forward attempt (initial + any retries triggered from the UI). */
  attempts: ForwardAttempt[];
  /** Signature verification result. Optional on write; defaults to "unverified". */
  verification?: EventVerification;
}

/**
 * Sample received events seeded by `loadMockData()` use this id prefix so they
 * can be told apart from genuinely-received tunnel events. They represent mock
 * data and must not leak into the UI once real data has been synced.
 */
export const MOCK_EVENT_ID_PREFIX = "MOCK-RCV-";

/**
 * Envelope id prefix for events fired by the emulator / Sandbox simulator
 * (see buildWebhookEnvelope). Distinct from MOCK_EVENT_ID_PREFIX: these are
 * synthetic deliveries the developer triggered, not seeded samples.
 */
export const MOCK_DELIVERY_ID_PREFIX = "WH-MOCK-";

/** True for seeded mock events (not real tunnel deliveries). */
export function isMockEvent(event: Pick<ReceivedEvent, "id">): boolean {
  return event.id.startsWith(MOCK_EVENT_ID_PREFIX);
}

/**
 * Delete every synthetic event — seeded samples AND emulator/simulator-fired
 * deliveries — keeping only genuine tunnel events. Called when a real sync
 * exits mock mode, so offline artifacts don't linger in the event feed or
 * skew the dashboard's delivery stats. Events fired from the Sandbox later,
 * while in real mode, are unaffected (they're created after this runs).
 */
export async function clearMockEvents(): Promise<void> {
  await ensureSchema();
  await db.execute({
    sql: `DELETE FROM webhook_events WHERE id LIKE ? OR id LIKE ?`,
    args: [`${MOCK_EVENT_ID_PREFIX}%`, `${MOCK_DELIVERY_ID_PREFIX}%`],
  });
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function rowToEvent(row: Row): ReceivedEvent {
  const v = String(row.verification ?? "");
  return {
    id: String(row.id),
    type: String(row.type),
    receivedAt: String(row.received_at),
    headers: JSON.parse(String(row.headers)) as Record<string, string>,
    rawBody: String(row.raw_body),
    forwarded: Number(row.forwarded) === 1,
    attempts: JSON.parse(String(row.attempts)) as ForwardAttempt[],
    verification:
      v === "verified" || v === "failed" || v === "polled"
        ? (v as EventVerification)
        : "unverified",
  };
}

// ─── Store API ────────────────────────────────────────────────────────────────

function eventInsertArgs(event: ReceivedEvent) {
  return [
    event.id,
    event.type,
    event.receivedAt,
    JSON.stringify(event.headers),
    event.rawBody,
    event.forwarded ? 1 : 0,
    JSON.stringify(event.attempts),
    event.verification ?? "unverified",
  ];
}

/**
 * Insert or replace a received event. Used by the emulator and the sample-data
 * seeder, where re-running intentionally refreshes the fixed-id sample rows.
 */
export async function addEvent(event: ReceivedEvent): Promise<void> {
  await ensureSchema();
  await db.execute({
    sql: `INSERT OR REPLACE INTO webhook_events
            (id, type, received_at, headers, raw_body, forwarded, attempts, verification)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: eventInsertArgs(event),
  });
}

/**
 * Insert a received event only if its transmission id hasn't been seen.
 * Returns false for duplicates. This is the write path for tunnel deliveries:
 * the id is the attacker-controllable PayPal-Transmission-Id header, so a
 * replayed or id-colliding delivery must never overwrite a stored event or be
 * processed twice.
 */
/**
 * True when a stored delivery already carries this PayPal event id — either
 * as its row id (a previously-polled event) or inside its body (an event
 * that arrived through the tunnel, whose row is keyed by TRANSMISSION id).
 *
 * This is poll mode's cross-mode dedup guard: the primary key alone can't
 * see that a tunnel delivery and a polled fetch are the same logical event,
 * because they key rows differently.
 */
export async function hasEventWithPayloadId(eventId: string): Promise<boolean> {
  await ensureSchema();
  // PayPal event ids are [A-Z0-9-]; strip LIKE wildcards defensively anyway.
  const clean = eventId.replace(/[%_]/g, "");
  if (!clean) return false;
  const result = await db.execute({
    sql: `SELECT 1 FROM webhook_events WHERE id = ? OR raw_body LIKE ? LIMIT 1`,
    args: [clean, `%"id":"${clean}"%`],
  });
  return result.rows.length > 0;
}

export async function addEventIfNew(event: ReceivedEvent): Promise<boolean> {
  await ensureSchema();
  const result = await db.execute({
    sql: `INSERT INTO webhook_events
            (id, type, received_at, headers, raw_body, forwarded, attempts, verification)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO NOTHING`,
    args: eventInsertArgs(event),
  });
  return result.rowsAffected > 0;
}

/** Return the 200 most recent events, newest first. */
export async function getEvents(): Promise<ReceivedEvent[]> {
  await ensureSchema();
  const result = await db.execute(
    `SELECT * FROM webhook_events ORDER BY received_at DESC LIMIT 200`,
  );
  return result.rows.map(rowToEvent);
}

/**
 * One page of events, newest first. `excludeMockSeeds` hides the seeded
 * MOCK-RCV-* sample rows (the post-sync view) at the SQL level so pagination
 * counts stay consistent with the rows returned.
 */
export async function getEventsPage(opts: {
  limit: number;
  offset?: number;
  excludeMockSeeds?: boolean;
}): Promise<ReceivedEvent[]> {
  await ensureSchema();
  const where = opts.excludeMockSeeds ? `WHERE id NOT LIKE ?` : "";
  const args: (string | number)[] = opts.excludeMockSeeds
    ? [`${MOCK_EVENT_ID_PREFIX}%`]
    : [];
  args.push(opts.limit, opts.offset ?? 0);
  const result = await db.execute({
    sql: `SELECT * FROM webhook_events ${where}
          ORDER BY received_at DESC LIMIT ? OFFSET ?`,
    args,
  });
  return result.rows.map(rowToEvent);
}

/** Per-event-type delivery aggregate for the handler coverage report. */
export interface CoverageStat {
  type: string;
  /** Events of this type received/emitted (seeded samples excluded). */
  total: number;
  /** Events the forward target accepted (2xx). */
  accepted: number;
  /** Events with at least one forward attempt (accepted or not). */
  attempted: number;
  lastReceivedAt: string | null;
  lastAcceptedAt: string | null;
}

/**
 * Aggregate delivery outcomes per event type. Seeded MOCK-RCV-* samples are
 * excluded — their pre-baked "deliveries" are fixtures, and coverage must
 * reflect the developer's actual handler, not sample history. Emulator/
 * simulator-fired WH-MOCK-* deliveries are real POSTs to the forward target
 * and count.
 */
export async function getCoverageStats(): Promise<CoverageStat[]> {
  await ensureSchema();
  const result = await db.execute({
    sql: `SELECT type,
                 COUNT(*) AS total,
                 SUM(forwarded) AS accepted,
                 SUM(CASE WHEN attempts != '[]' THEN 1 ELSE 0 END) AS attempted,
                 MAX(received_at) AS last_received,
                 MAX(CASE WHEN forwarded = 1 THEN received_at END) AS last_accepted
          FROM webhook_events
          WHERE id NOT LIKE ?
          GROUP BY type`,
    args: [`${MOCK_EVENT_ID_PREFIX}%`],
  });
  return result.rows.map((row) => ({
    type: String(row.type),
    total: Number(row.total),
    accepted: Number(row.accepted ?? 0),
    attempted: Number(row.attempted ?? 0),
    lastReceivedAt: row.last_received ? String(row.last_received) : null,
    lastAcceptedAt: row.last_accepted ? String(row.last_accepted) : null,
  }));
}

/** Total stored events, optionally excluding seeded MOCK-RCV-* samples. */
export async function countEvents(excludeMockSeeds = false): Promise<number> {
  await ensureSchema();
  const result = excludeMockSeeds
    ? await db.execute({
        sql: `SELECT COUNT(*) AS count FROM webhook_events WHERE id NOT LIKE ?`,
        args: [`${MOCK_EVENT_ID_PREFIX}%`],
      })
    : await db.execute(`SELECT COUNT(*) AS count FROM webhook_events`);
  return Number(result.rows[0]?.count ?? 0);
}

/** Return a single event by its transmission ID. */
export async function getEvent(id: string): Promise<ReceivedEvent | undefined> {
  await ensureSchema();
  const result = await db.execute({
    sql: `SELECT * FROM webhook_events WHERE id = ? LIMIT 1`,
    args: [id],
  });
  return result.rows[0] ? rowToEvent(result.rows[0]) : undefined;
}

/** Return the total number of stored events. */
export async function getEventCount(): Promise<number> {
  await ensureSchema();
  const result = await db.execute(
    `SELECT COUNT(*) as count FROM webhook_events`,
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** Delete all stored events — used by the settings reset button. */
export async function clearAllEvents(): Promise<void> {
  await ensureSchema();
  await db.execute(`DELETE FROM webhook_events`);
}

/**
 * Append a forward attempt to an existing event.
 * Flips `forwarded = true` only when the attempt returned 2xx — the app
 * accepted the event. A 4xx is the handler rejecting it, which must show as
 * a failure. Once delivered, a later failed retry doesn't un-deliver it.
 */
export async function addAttempt(
  id: string,
  attempt: ForwardAttempt,
): Promise<void> {
  await ensureSchema();

  // Load current attempts so we can append
  const result = await db.execute({
    sql: `SELECT attempts, forwarded FROM webhook_events WHERE id = ? LIMIT 1`,
    args: [id],
  });
  if (!result.rows[0]) return;

  const current = JSON.parse(
    String(result.rows[0].attempts),
  ) as ForwardAttempt[];
  current.push(attempt);

  const wasForwarded = Number(result.rows[0].forwarded) === 1;
  const nowForwarded =
    wasForwarded ||
    (attempt.status !== null && attempt.status >= 200 && attempt.status < 300);

  await db.execute({
    sql: `UPDATE webhook_events SET attempts = ?, forwarded = ? WHERE id = ?`,
    args: [JSON.stringify(current), nowForwarded ? 1 : 0, id],
  });
}
