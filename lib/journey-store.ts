import "server-only";

import { randomUUID } from "node:crypto";
import type { Row } from "@libsql/client";
import { getDb } from "./db";
import {
  getApiLogPage,
  getApiLogsForSession,
  getResourceRefsForLogs,
  getApiLogById,
  resourceKindsForId,
  type ApiLogEntry,
} from "./api-log-store";
import { getEvent, getEventsForResources } from "./webhook-store";
import { getPaymentById, getReportedTransactionsForOrder } from "./sync-store";
import { getApiBase, getForwardUrl, getProxyBaseUrl, isOffline } from "./env";
import { nowIso } from "./now";
import {
  buildJourney,
  callRole,
  isJourneySourceId,
  rootLabel,
  isSuccessStatus,
  type Journey,
  type JourneyCall,
  type JourneyDelivery,
  type JourneyEvidence,
  type JourneyRoot,
  type JourneySession,
  type JourneyMode,
  type JourneySourceId,
  type JourneyStatus,
} from "./journey-model";

/**
 * Journey store — the recorded evidence one journey is built from.
 *
 * A journey is not stored. What is stored is the SESSION: a row in `journeys`
 * saying which recording was open, what the developer said they were about to
 * record, and which checkout it ended up following. The trace, the resource
 * states and the six guide steps are projected from the records themselves
 * every time the journey is read (lib/journey-model.ts), which is what makes a
 * saved journey immutable in the only way that matters: it cannot say anything
 * the recorded evidence does not say.
 *
 * Correlation, per #356 and #444, is explicit or absent:
 *
 *   calls       api_logs.session_id, stamped at ingest by the recording proxy,
 *               then narrowed to the calls that name this journey's order in a
 *               request path or a response body (api_log_resources).
 *   deliveries  webhook_events whose payload names the order or the capture,
 *               through resource_id / related_order_id.
 *   order state the payment record for that order id.
 *
 * Nothing is matched by amount, timestamp, proximity or the shape of an id,
 * and no journey borrows another's evidence: a second unrelated checkout in
 * the same session is offered to the developer as its own journey rather than
 * merged into this one.
 */

/** One recorded journey, as the session row holds it. */
export interface JourneyRow {
  id: string;
  /** Stamped onto api_logs.session_id for as long as this is recording. */
  recordingId: string;
  source: JourneySourceId;
  mode: JourneyMode;
  status: JourneyStatus;
  startedAt: string;
  /** Set when the recording stopped: the evidence window's upper bound. */
  endedAt?: string;
  savedAt?: string;
  focusOrderId?: string;
}

/**
 * Bounds. A journey is one checkout, so these are generous: a recording that
 * genuinely holds more calls than this is a session the developer left open,
 * and truncating it is better than an unbounded read on every page render.
 */
const MAX_JOURNEY_CALLS = 200;

const MAX_JOURNEY_DELIVERIES = 50;

/** Reporting rows that reference one order. A handful in practice. */
const MAX_REPORTED_ROWS = 20;

/**
 * The longest id a seeded journey will look up. The same ceiling
 * lib/request-correlation.ts puts on a stored resource id, because a longer
 * one cannot be in the table this reads.
 */
const MAX_SEED_ID_LENGTH = 64;

/** How many saved journeys the list page reads. */
export const JOURNEY_LIST_LIMIT = 50;

const STATUSES: readonly JourneyStatus[] = ["recording", "saved", "discarded"];

const MODES: readonly JourneyMode[] = ["offline", "sandbox"];

function rowToJourney(row: Row): JourneyRow | null {
  const id = String(row.id ?? "");
  const recordingId = String(row.recording_id ?? "");
  const source = String(row.source ?? "");
  const mode = String(row.mode ?? "");
  const status = String(row.status ?? "");
  const startedAt = String(row.started_at ?? "");
  /* A row whose vocabulary this build does not know is dropped rather than
     coerced: a journey rendered under the wrong source would make a coverage
     claim the recording never supported. */
  if (!id || !recordingId || !startedAt) return null;
  if (!isJourneySourceId(source)) return null;
  if (!MODES.includes(mode as JourneyMode)) return null;
  if (!STATUSES.includes(status as JourneyStatus)) return null;
  return {
    id,
    recordingId,
    source,
    mode: mode as JourneyMode,
    status: status as JourneyStatus,
    startedAt,
    ...(row.ended_at ? { endedAt: String(row.ended_at) } : {}),
    ...(row.saved_at ? { savedAt: String(row.saved_at) } : {}),
    ...(row.focus_order_id ? { focusOrderId: String(row.focus_order_id) } : {}),
  };
}

const JOURNEY_COLUMNS =
  "id, recording_id, source, mode, status, started_at, ended_at, saved_at, focus_order_id";

/**
 * The open recording, or null.
 *
 * At most one row is ever `recording`: `startRecording` refuses to open a
 * second one, so two tabs cannot each believe they own the proxy's stamp.
 */
export async function getRecordingJourney(): Promise<JourneyRow | null> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${JOURNEY_COLUMNS} FROM journeys
           WHERE status = 'recording'
           ORDER BY started_at DESC
           LIMIT 1`,
    args: [],
  });
  const row = result.rows[0];
  return row ? rowToJourney(row) : null;
}

/**
 * The id the recording proxy stamps onto every call it records.
 *
 * Read per proxied request rather than cached: the cache would have to be
 * invalidated from four call sites and the cost it saves is one point lookup
 * on `idx_j_status` against a local file. A stale stamp would attach a
 * developer's checkout to a recording they had already stopped, which is
 * exactly the kind of claim this feature must not make.
 */
export async function activeRecordingId(): Promise<string | null> {
  const open = await getRecordingJourney();
  return open?.recordingId ?? null;
}

export async function getJourneyRow(id: string): Promise<JourneyRow | null> {
  if (!id) return null;
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${JOURNEY_COLUMNS} FROM journeys WHERE id = ? LIMIT 1`,
    args: [id],
  });
  const row = result.rows[0];
  return row ? rowToJourney(row) : null;
}

/** Saved journeys, newest first. A discarded recording is not history. */
export async function listJourneyRows(
  limit: number = JOURNEY_LIST_LIMIT,
): Promise<JourneyRow[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${JOURNEY_COLUMNS} FROM journeys
           WHERE status = 'saved'
           ORDER BY started_at DESC, id
           LIMIT ?`,
    args: [Math.max(1, Math.min(limit, JOURNEY_LIST_LIMIT))],
  });
  return result.rows
    .map(rowToJourney)
    .filter((row): row is JourneyRow => row !== null);
}

/** The focus order of every journey already cut from this recording. */
async function siblingFocusIds(
  recordingId: string,
  exceptJourneyId: string,
): Promise<string[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT focus_order_id FROM journeys
           WHERE recording_id = ? AND id != ? AND focus_order_id IS NOT NULL`,
    args: [recordingId, exceptJourneyId],
  });
  return result.rows
    .map((row) => String(row.focus_order_id ?? ""))
    .filter((id) => id !== "");
}

/**
 * Open a recording session.
 *
 * Idempotent on purpose: a second "Start recording" from another tab joins
 * the open session instead of opening a rival one, because the proxy can only
 * stamp one id and a developer with two half-recordings has no way to tell
 * which of them holds their checkout.
 */
export async function startRecording(
  source: JourneySourceId,
): Promise<JourneyRow> {
  const open = await getRecordingJourney();
  if (open) return open;
  const row: JourneyRow = {
    id: `jr_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
    recordingId: `rec_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
    source,
    mode: (await isOffline()) ? "offline" : "sandbox",
    status: "recording",
    startedAt: nowIso(),
  };
  const db = await getDb();
  await db.execute({
    sql: `INSERT INTO journeys
            (id, recording_id, source, mode, status, started_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
    args: [
      row.id,
      row.recordingId,
      row.source,
      row.mode,
      row.status,
      row.startedAt,
    ],
  });
  return row;
}

/**
 * Stop recording and keep the journey, however far it got.
 *
 * `ended_at` is the evidence window's upper bound, which is what makes the
 * saved journey immutable: a delivery that arrives afterwards belongs to
 * whatever the developer records next, not retroactively to this story.
 */
export async function saveRecording(id: string): Promise<void> {
  const at = nowIso();
  const db = await getDb();
  await db.execute({
    sql: `UPDATE journeys
             SET status = 'saved', ended_at = ?, saved_at = ?
           WHERE id = ? AND status = 'recording'`,
    args: [at, at, id],
  });
}

/**
 * Stop recording and keep nothing.
 *
 * The recorded calls themselves stay on the API Requests page — they are the
 * developer's own traffic, and Studio did record them — but no journey claims
 * them, so the 500-row cap treats them like any other call
 * (lib/api-log-store.ts).
 */
export async function discardRecording(id: string): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE journeys
             SET status = 'discarded', ended_at = ?
           WHERE id = ? AND status = 'recording'`,
    args: [nowIso(), id],
  });
}

/**
 * Remember which checkout a recording follows.
 *
 * Written the first time a create order call answers, so a reload cannot pick
 * a different root: the focus is a recorded decision rather than a function of
 * whatever happens to be newest.
 */
export async function noteFocusOrder(
  id: string,
  orderId: string,
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE journeys SET focus_order_id = ?
           WHERE id = ? AND focus_order_id IS NULL`,
    args: [orderId, id],
  });
}

/** A journey cut from a recording that is still open, for a root it left. */
async function cutSibling(
  parent: JourneyRow,
  focusOrderId: string,
): Promise<void> {
  const at = nowIso();
  const db = await getDb();
  await db.execute({
    sql: `INSERT INTO journeys
            (id, recording_id, source, mode, status, started_at, ended_at,
             saved_at, focus_order_id)
          VALUES (?, ?, ?, ?, 'saved', ?, ?, ?, ?)`,
    args: [
      `jr_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      parent.recordingId,
      parent.source,
      parent.mode,
      parent.startedAt,
      at,
      at,
      focusOrderId,
    ],
  });
}

/**
 * Follow the new checkout instead, and keep the one being abandoned.
 *
 * The evidence is not moved or copied: both journeys read the same recorded
 * calls and each takes only the ones naming its own order, which is why
 * switching focus cannot make one checkout borrow the other's steps.
 */
export async function switchFocus(id: string, orderId: string): Promise<void> {
  const row = await getJourneyRow(id);
  if (!row || row.status !== "recording") return;
  if (row.focusOrderId && row.focusOrderId !== orderId) {
    await cutSibling(row, row.focusOrderId);
  }
  const db = await getDb();
  await db.execute({
    sql: `UPDATE journeys SET focus_order_id = ? WHERE id = ? AND status = 'recording'`,
    args: [orderId, id],
  });
}

/** Preserve the other checkout as its own journey and keep following this one. */
export async function keepSeparate(id: string, orderId: string): Promise<void> {
  const row = await getJourneyRow(id);
  if (!row || row.status !== "recording") return;
  if (row.focusOrderId === orderId) return;
  const existing = await siblingFocusIds(row.recordingId, row.id);
  if (existing.includes(orderId)) return;
  await cutSibling(row, orderId);
}

/**
 * Everything one journey is built from, read in parallel.
 *
 * The two sequential steps are unavoidable and no more: the deliveries can
 * only be asked for once the ids they must name are known, and the payment
 * record can only be asked for once the order id is.
 */
export async function buildJourneyFor(row: JourneyRow): Promise<Journey> {
  const [logs, resolvedRoots] = await Promise.all([
    getApiLogsForSession(row.recordingId, { limit: MAX_JOURNEY_CALLS }),
    siblingFocusIds(row.recordingId, row.id),
  ]);

  /* A saved journey is history: evidence recorded after it stopped belongs to
     whatever was recorded next. Filtered here rather than in SQL because the
     read is already bounded and one predicate in two places drifts. */
  const endedAt = row.endedAt;
  const inWindow = endedAt
    ? logs.filter((log) => log.createdAt <= endedAt)
    : logs;

  const journey = await assemble({
    session: {
      id: row.id,
      recordingId: row.recordingId,
      source: row.source,
      mode: row.mode,
      status: row.status,
      startedAt: row.startedAt,
      ...(row.endedAt ? { endedAt: row.endedAt } : {}),
      ...(row.savedAt ? { savedAt: row.savedAt } : {}),
      ...(row.focusOrderId ? { focusOrderId: row.focusOrderId } : {}),
    },
    logs: inWindow,
    resolvedRoots,
  });

  /* Persist the focus the moment the evidence names one, so the first
     supported root request stays this recording's root even after a reload
     and even if a second checkout arrives while the page is open. */
  if (row.status === "recording" && !row.focusOrderId && journey.focusOrderId) {
    await noteFocusOrder(row.id, journey.focusOrderId);
  }

  return journey;
}

/**
 * A journey built from one recorded resource id, with no session behind it.
 *
 * The way into a journey from the records a developer is already reading: an
 * API request row, a payment, a webhook delivery (#447 task 9). It claims
 * nothing a session would claim, so its source is `unknown`, and its guide is
 * five steps rather than six: Studio was not listening, and a step cannot be
 * checked off from something that did not happen.
 *
 * A seed is whatever a developer was looking at when they pressed Inspect,
 * resolved in this order, each from an explicit record:
 *
 *   an order         the checkout it names, whole
 *   any other kind   its own calls and deliveries, with NO checkout guide
 *                    over them (#356: the inspector is read-only history)
 *   a delivery id    the order its payload names, else the delivery alone
 *   a call id        that one call, even if it linked to no resource
 *
 * Returns null when nothing was recorded for that id, which is the honest
 * answer the route turns into a 404 rather than an empty story.
 */
export async function buildJourneyForResource(
  resourceId: string,
): Promise<Journey | null> {
  const trimmed = resourceId.trim();
  if (!trimmed || trimmed.length > MAX_SEED_ID_LENGTH) return null;

  const [kinds, seedPage, delivery, call] = await Promise.all([
    resourceKindsForId(trimmed),
    getApiLogPage(
      { by: "resource", value: trimmed },
      { limit: MAX_JOURNEY_CALLS, offset: 0 },
    ),
    getEvent(trimmed),
    getApiLogById(trimmed),
  ]);

  /* A delivery, seeded by its transmission id. When its payload named an
     order, the order is the better story and the delivery is part of it;
     when it named something else, the delivery IS the story. */
  if (seedPage.logs.length === 0 && delivery) {
    const orderFromDelivery = delivery.relatedOrderId?.trim();
    if (orderFromDelivery) return buildJourneyForResource(orderFromDelivery);
    return inspected({
      root: { kind: "webhook", id: trimmed, label: rootLabel("webhook") },
      logs: [],
      startedAt: delivery.receivedAt,
      mode: "offline",
    });
  }

  /* One recorded call, seeded by its own id. Reached only when the id is not
     a resource and not a delivery, which is the case that linked to nothing:
     a token exchange, or a create the target refused before minting an id. */
  if (seedPage.logs.length === 0 && call) {
    return inspected({
      root: { kind: "request", id: trimmed, label: rootLabel("request") },
      logs: [call],
      startedAt: call.createdAt,
      mode: call.target === "emulator" ? "offline" : "sandbox",
    });
  }

  if (seedPage.logs.length === 0) return null;

  /* Which order this resource belongs to, from an explicit link only: the id
     itself when it IS an order, else an order id one of those same calls
     named. A capture's response carries its order in
     supplementary_data.related_ids, which is where this comes from. */
  const seedRefs = await getResourceRefsForLogs(
    seedPage.logs.map((log) => log.id),
  );
  const orderId = kinds.includes("order")
    ? trimmed
    : Object.values(seedRefs)
        .flat()
        .find((ref) => ref.kind === "order")?.id;

  /* A resource that belongs to no order is its own story, and the checkout
     guide is not one of the things it can be told with: a subscription, an
     invoice, a payout or a dispute settles none of six steps about a
     checkout. It keeps the trace, the resource map and the evidence. */
  const ownKind = kinds[0];
  if (!orderId && ownKind) {
    const ordered = byCreatedAt(seedPage.logs);
    const earliest = ordered[0];
    return inspected({
      root: { kind: ownKind, id: trimmed, label: rootLabel(ownKind) },
      logs: ordered,
      startedAt: earliest?.createdAt ?? nowIso(),
      mode: ordered.every((log) => log.target === "emulator")
        ? "offline"
        : "sandbox",
    });
  }

  /* With the order known, read the whole checkout rather than only the calls
     that named the seed: a journey opened from a capture should still show
     the create that minted its order. */
  const orderPage =
    orderId && orderId !== trimmed
      ? await getApiLogPage(
          { by: "resource", value: orderId },
          { limit: MAX_JOURNEY_CALLS, offset: 0 },
        )
      : { logs: [], total: 0 };

  const byId = new Map<string, ApiLogEntry>();
  for (const log of [...seedPage.logs, ...orderPage.logs]) {
    byId.set(log.id, log);
  }
  const logs = byCreatedAt([...byId.values()]);
  const first = logs[0];
  if (!first) return null;

  return assemble({
    session: {
      id: trimmed,
      /* No recording stamped these calls. The empty string is not a session
         id and never matches one, which is the point. */
      recordingId: "",
      source: "unknown",
      /* Read from the calls themselves: the proxy recorded which target
         answered, so the mode is evidence rather than today's setting. */
      mode: logs.every((log) => log.target === "emulator")
        ? "offline"
        : "sandbox",
      status: "inspected",
      startedAt: first.createdAt,
      ...(orderId ? { focusOrderId: orderId } : {}),
    },
    logs,
    resolvedRoots: [],
  });
}

/** Recorded calls oldest first, with a stable tie-break on the id. */
function byCreatedAt(logs: readonly ApiLogEntry[]): ApiLogEntry[] {
  return [...logs].sort((left, right) =>
    left.createdAt === right.createdAt
      ? left.id.localeCompare(right.id)
      : left.createdAt.localeCompare(right.createdAt),
  );
}

/**
 * A journey about something that is not a checkout.
 *
 * Its deliveries are the ones whose payload names the root explicitly, which
 * is the same rule a checkout's webhook step uses, and its calls are the ones
 * api_log_resources says named it. The model returns it with no steps, so
 * nothing here has to decide what a checkout guide would mean for a payout.
 */
async function inspected(input: {
  root: JourneyRoot;
  logs: readonly ApiLogEntry[];
  startedAt: string;
  mode: JourneyMode;
}): Promise<Journey> {
  const { root, logs, startedAt, mode } = input;
  return assemble({
    session: {
      id: root.id,
      /* No recording stamped these calls. The empty string is not a session
         id and never matches one, which is the point. */
      recordingId: "",
      source: "unknown",
      mode,
      status: "inspected",
      startedAt,
    },
    logs,
    resolvedRoots: [],
    root,
  });
}

/**
 * Everything a journey is built from, read in parallel once its calls are
 * known.
 *
 * The sequential steps are unavoidable and no more: deliveries can only be
 * asked for once the ids they must name are known, and the payment record and
 * the reporting rows only once the order id is.
 */
async function assemble(input: {
  session: JourneySession;
  logs: readonly ApiLogEntry[];
  resolvedRoots: readonly string[];
  root?: JourneyRoot;
}): Promise<Journey> {
  const { session, logs: inWindow, resolvedRoots, root } = input;
  const [refs, proxyBase, offline, apiBase] = await Promise.all([
    getResourceRefsForLogs(inWindow.map((log) => log.id)),
    Promise.resolve(getProxyBaseUrl()),
    isOffline(),
    getApiBase(),
  ]);
  const proxyHost = hostOf(proxyBase);
  const calls: JourneyCall[] = inWindow.map((log) => ({
    id: log.id,
    method: log.method,
    path: log.path,
    status: log.status,
    durationMs: log.durationMs,
    target: log.target,
    ...(log.debugId ? { debugId: log.debugId } : {}),
    ...(log.requestId ? { requestId: log.requestId } : {}),
    createdAt: log.createdAt,
    requestBody: log.requestBody,
    responseBody: log.responseBody,
    /* The address the call arrived on. The recording itself is the evidence
       that it did: only the proxy route writes these rows, so a call that
       reached PayPal directly has none. */
    ...(proxyHost ? { host: proxyHost } : {}),
    refs: refs[log.id] ?? [],
  }));

  /* The ids a delivery is allowed to name. Read from the recorded calls, so a
     payload naming something this recording never saw cannot settle a step. */
  const focusOrderId =
    session.focusOrderId ?? firstCreatedOrderId(calls, resolvedRoots);
  const namedIds = new Set<string>();
  if (focusOrderId) {
    namedIds.add(focusOrderId);
    for (const call of calls) {
      const role = callRole(call.path);
      if (!("orderId" in role) || role.orderId !== focusOrderId) continue;
      if (!isSuccessStatus(call.status)) continue;
      for (const ref of call.refs) {
        if (ref.kind === "capture" && ref.source === "response") {
          namedIds.add(ref.id);
        }
      }
    }
  }

  const [deliveryRows, payment, reported] = await Promise.all([
    namedIds.size > 0
      ? getEventsForResources([...namedIds], MAX_JOURNEY_DELIVERIES)
      : Promise.resolve([]),
    focusOrderId ? getPaymentById(focusOrderId) : Promise.resolve(null),
    focusOrderId
      ? getReportedTransactionsForOrder(focusOrderId, MAX_REPORTED_ROWS)
      : Promise.resolve([]),
  ]);

  const deliveries: JourneyDelivery[] = deliveryRows
    .filter((event) => !session.endedAt || event.receivedAt <= session.endedAt)
    .map((event) => ({
      id: event.id,
      type: event.type,
      receivedAt: event.receivedAt,
      ...(event.resourceId ? { resourceId: event.resourceId } : {}),
      ...(event.relatedOrderId ? { relatedOrderId: event.relatedOrderId } : {}),
      verification: event.verification ?? "unverified",
      origin: event.origin ?? "unknown",
      forwarded: event.forwarded,
      ...(event.forwardBlockReason
        ? { forwardBlockReason: event.forwardBlockReason }
        : {}),
      attempts: event.attempts,
      rawBody: event.rawBody,
    }));

  const forwardUrl = getForwardUrl();
  const evidence: JourneyEvidence = {
    session,
    proxyBase,
    targetLabel: offline ? "Local emulator" : (hostOf(apiBase) ?? apiBase),
    forwardUrl: forwardUrl === "" ? null : forwardUrl,
    calls,
    deliveries,
    resolvedRoots,
    ...(root ? { root } : {}),
    ...(reported.length > 0 ? { reportedTransactions: reported } : {}),
    ...(payment
      ? {
          order: {
            id: payment.id,
            status: payment.status,
            amount: payment.amount,
            currency: payment.currency,
            ...(payment.kind === "order" && payment.intent
              ? { intent: payment.intent }
              : {}),
          },
        }
      : {}),
  };

  return buildJourney(evidence);
}

/** The order id of the first create order call this recording answered. */
function firstCreatedOrderId(
  calls: readonly JourneyCall[],
  resolvedRoots: readonly string[],
): string | undefined {
  for (const call of calls) {
    if (callRole(call.path).role !== "create-order") continue;
    if (call.method !== "POST" || !isSuccessStatus(call.status)) continue;
    const orderId = call.refs.find(
      (ref) => ref.kind === "order" && ref.source === "response",
    )?.id;
    /* A root already cut into its own journey is not this one's root. */
    if (orderId && !resolvedRoots.includes(orderId)) return orderId;
  }
  return undefined;
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}
