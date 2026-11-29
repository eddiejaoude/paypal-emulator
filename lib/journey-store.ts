import "server-only";

import { randomUUID } from "node:crypto";
import type { Row } from "@libsql/client";
import { cache } from "react";
import { getDb } from "./db";
import {
  getApiLogPage,
  getApiLogsForSession,
  getResourceRefsForLogs,
  getApiLogById,
  resourceKindsForId,
  type ApiLogEntry,
} from "./api-log-store";
import type { ResourceKind, ResourceRef } from "./request-correlation";
import {
  getEvent,
  getEventsForResources,
  getEventsNamingId,
  type ReceivedEvent,
} from "./webhook-store";
import { getPaymentById, getReportedTransactionsForOrder } from "./sync-store";
import { getApiBase, getForwardUrl, getProxyBaseUrl, isOffline } from "./env";
import { nowIso } from "./now";
import {
  buildJourney,
  callRole,
  completedCount,
  failedStep,
  isJourneySourceId,
  rootLabel,
  isSuccessStatus,
  type Journey,
  type JourneyCall,
  type JourneyDelivery,
  type JourneyEvidence,
  type JourneyOutcome,
  type JourneyOutcomeSummary,
  type JourneyRoot,
  type JourneySession,
  type JourneyMode,
  type JourneySourceId,
  type JourneyStatus,
  type SelectableSourceId,
} from "./journey-model";

/**
 * Journey store — the recorded evidence one journey is built from.
 * A journey's EVIDENCE is never stored. What is stored is the SESSION: a row
 * in `journeys` saying which recording was open, what the developer said they
 * were about to record, and which checkout it ended up following. The trace,
 * the resource states and the guide steps are projected from the records
 * themselves every time a journey is read (lib/journey-model.ts),
 * which is what makes a saved journey immutable in the only way that matters:
 * it cannot say anything the recorded evidence does not say.
 *
 * A SAVED journey is history, so its projection cannot change: its title,
 * outcome and step counts are computed once at save and stamped onto the
 * same `journeys` row (Decision B, #444 review). The LIST page reads that
 * stamped summary rather than projecting every saved journey on every
 * render; a saved journey's own page (app/dashboard/journeys/[id]/page.tsx)
 * and the open recording are both still projected from the records.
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
export const MAX_SEED_ID_LENGTH = 64;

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
 * The summary a saved journey carries in its own row (Decision B, #444
 * review), read alongside JOURNEY_COLUMNS so the list needs no projection.
 */
const SUMMARY_COLUMNS = `${JOURNEY_COLUMNS}, title, outcome, completed_steps, total_steps, failed_position`;

const OUTCOMES: readonly JourneyOutcome[] = [
  "complete",
  "failed",
  "incomplete",
];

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
 * Request-scoped read for Server Components that render the layout and page
 * together. Mutation paths keep using getRecordingJourney directly so a
 * read after a write cannot inherit a stale render result.
 */
export const getRecordingJourneyForRender = cache(getRecordingJourney);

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

/**
 * The sources the saved journeys were recorded from, each named once: the
 * first-session card's "Record a journey" row (#1027). An example-store or
 * Test Lab journey proves PayPal Emulator and PayPal, not the developer's UI, so the
 * card has to tell those apart from one recorded from the application rather
 * than ask "is there any saved journey".
 *
 * A DISTINCT over every saved row rather than a read of the newest
 * JOURNEY_LIST_LIMIT: an application journey older than fifty example runs
 * still answers the question. A source this build does not know is dropped,
 * as rowToJourney drops it.
 */
export async function savedJourneySources(): Promise<SelectableSourceId[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT DISTINCT source FROM journeys WHERE status = 'saved'`,
    args: [],
  });
  return result.rows
    .map((row) => String(row.source ?? ""))
    .filter(isJourneySourceId);
}

/**
 * A saved journey as the list renders it, WITHOUT its evidence (Decision B,
 * #444 review). The outcome half is JourneyModel's shared shape so the row's
 * chip is the one object every surface reads (outcomeChip in
 * lib/journey-model.ts); the rest is what the row shows beside it.
 */
export interface JourneySummary extends JourneyOutcomeSummary {
  id: string;
  title: string;
  source: JourneySourceId;
  mode: JourneyMode;
  savedAt?: string;
}

/** The stamped summary, or null when a row predates the summary columns. */
function summaryFromRow(row: JourneyRow, raw: Row): JourneySummary | null {
  const { title, outcome, completed_steps, total_steps, failed_position } = raw;
  if (title == null || outcome == null || completed_steps == null) return null;
  if (total_steps == null) return null;
  const outcomeText = String(outcome);
  if (!OUTCOMES.includes(outcomeText as JourneyOutcome)) return null;
  return {
    id: row.id,
    title: String(title),
    source: row.source,
    mode: row.mode,
    outcome: outcomeText as JourneyOutcome,
    completedSteps: Number(completed_steps),
    totalSteps: Number(total_steps),
    ...(failed_position == null
      ? {}
      : { failedPosition: Number(failed_position) }),
    ...(row.savedAt ? { savedAt: row.savedAt } : {}),
  };
}

/** The same summary, projected live for a row saved before this build. */
function summaryFromJourney(row: JourneyRow, journey: Journey): JourneySummary {
  const failed = failedStep(journey.steps);
  return {
    id: row.id,
    title: journey.title,
    source: row.source,
    mode: row.mode,
    outcome: journey.outcome,
    completedSteps: completedCount(journey.steps),
    totalSteps: journey.steps.length,
    ...(failed ? { failedPosition: failed.position } : {}),
    ...(row.savedAt ? { savedAt: row.savedAt } : {}),
  };
}

/**
 * The same summary as the five column values a writer binds, in the order
 * both INSERT and UPDATE below list them. One mapping, because a sibling cut
 * by `cutSibling` and the focused journey saved by `saveRecording` are both
 * saved journeys and the list cannot tell them apart. `failed_position` is
 * the 1-based step the chip names, and is NULL for a journey that did not
 * fail.
 */
function summaryColumns(
  journey: Journey,
): [string, JourneyOutcome, number, number, number | null] {
  const failed = failedStep(journey.steps);
  return [
    journey.title,
    journey.outcome,
    completedCount(journey.steps),
    journey.steps.length,
    failed ? failed.position : null,
  ];
}

/**
 * The saved list as the page renders it: one summary per saved journey,
 * newest first, WITHOUT projecting the journey (Decision B, #444 review).
 * The summary was stamped at save, so a normal row is served from its own
 * columns and the list is one query rather than fifty full builds.
 *
 * The only row that carries NULL summary columns is one saved before those
 * columns existed: every writer stamps them, the focused journey in
 * `saveRecording` and each concurrent checkout in `cutSibling`. There is no
 * backfill migration, so such a row is projected live here instead. The
 * fallback is therefore bounded by how many pre-build journeys a developer
 * kept, and those builds run together rather than as a query per row.
 */
export async function listJourneySummaries(
  limit: number = JOURNEY_LIST_LIMIT,
): Promise<JourneySummary[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${SUMMARY_COLUMNS} FROM journeys
           WHERE status = 'saved'
           ORDER BY started_at DESC, id
           LIMIT ?`,
    args: [Math.max(1, Math.min(limit, JOURNEY_LIST_LIMIT))],
  });
  const rows = result.rows.flatMap((raw) => {
    const row = rowToJourney(raw);
    return row ? [{ row, raw }] : [];
  });
  return Promise.all(
    rows.map(
      async ({ row, raw }) =>
        summaryFromRow(row, raw) ??
        summaryFromJourney(row, await buildJourneyFor(row)),
    ),
  );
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
 *
 * The read-then-insert above is not enough on its own: two starts that both
 * see no open row would both insert. The partial unique index
 * idx_j_one_recording (lib/db.ts) makes that unrepresentable, refusing the
 * loser with a constraint error, so here that error is turned back into the
 * same "join the open one" answer rather than surfaced to the developer.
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
  try {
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
  } catch (error) {
    /* The unique index refused a second open recording: another start won
       the race between the read above and this insert. Return the row it
       opened, which is the recording this developer's proxy is now stamping.
       Any other failure is a real one and is rethrown with its cause. */
    const winner = await getRecordingJourney();
    if (winner) return winner;
    throw new Error("Could not open a recording session.", { cause: error });
  }
  return row;
}

/**
 * Stop recording and keep the journey, however far it got.
 *
 * `ended_at` is the evidence window's upper bound, which is what makes the
 * saved journey immutable: a delivery that arrives afterwards belongs to
 * whatever the developer records next, not retroactively to this story.
 *
 * One build per journey serves both save-time decisions (#444 review).
 * Decision A: every unresolved concurrent checkout the recording saw is cut
 * into its own journey rather than vanishing when the focused one is saved,
 * so a developer who left the "a second create order arrived" prompt open
 * does not silently lose the second checkout. Decision B: the saved journey
 * is history, so its title, outcome and step counts are stamped onto the row
 * here and the list reads them rather than re-projecting every save on every
 * render. `cutSibling` stamps each sibling the same way, from its own build.
 */
export async function saveRecording(id: string): Promise<void> {
  const row = await getJourneyRow(id);
  if (!row || row.status !== "recording") return;

  /* The window closes BEFORE the build, not after it: `at` is this journey's
     ended_at, and buildJourneyFor filters the evidence on it, so the summary
     stamped below is by construction the projection the journey's own page
     will make. Taken the other way round, a call or a delivery landing
     during the six-query build would be inside the page's projection and
     outside the stamped outcome and step counts (#444 review round 2). */
  const at = nowIso();
  const journey = await buildJourneyFor({ ...row, endedAt: at });

  /* Decision A: keep each concurrent checkout separate. otherRoots already
     excludes the focus and the siblings this recording cut earlier, and the
     siblingFocusIds re-read guards against a root cut since the build. */
  const alreadyCut = new Set(await siblingFocusIds(row.recordingId, row.id));
  for (const other of journey.otherRoots) {
    if (!other.orderId || other.orderId === journey.focusOrderId) continue;
    if (alreadyCut.has(other.orderId)) continue;
    await cutSibling(row, other.orderId);
    alreadyCut.add(other.orderId);
  }

  /* Decision B: stamp the summary the list reads, computed from the build
     above and mapped by the same summaryColumns the sibling INSERT uses. */
  const db = await getDb();
  await db.execute({
    sql: `UPDATE journeys
             SET status = 'saved', ended_at = ?, saved_at = ?,
                 title = ?, outcome = ?, completed_steps = ?, total_steps = ?,
                 failed_position = ?
           WHERE id = ? AND status = 'recording'`,
    args: [at, at, ...summaryColumns(journey), id],
  });
}

/**
 * Stop recording and keep nothing.
 *
 * The recorded calls themselves stay on the API Requests page — they are the
 * developer's own traffic, and PayPal Emulator did record them — but no journey claims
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
 * Remember which checkout the OPEN recording follows, stamped at INGEST the
 * first time a create order call answers on the proxy (app/api/paypal). A
 * recorded decision rather than a function of whatever a later render finds
 * newest, which is what lets buildJourneyFor stay read-only.
 *
 * Keyed on the recording id the proxy stamped the call with, and gated on the
 * still-open recording, so the stamp cannot land on a saved sibling that
 * shares the recording id. Only the first create wins: focus_order_id is
 * written once here and never overwritten, so a reload cannot pick a
 * different root and a second checkout that arrives later does not move it.
 */
export async function noteFocusOrder(
  recordingId: string,
  orderId: string,
): Promise<void> {
  if (!recordingId || !orderId) return;
  const db = await getDb();
  await db.execute({
    sql: `UPDATE journeys SET focus_order_id = ?
           WHERE recording_id = ? AND status = 'recording'
             AND focus_order_id IS NULL`,
    args: [orderId, recordingId],
  });
}

/**
 * A journey cut from a recording that is still open, for a root it left.
 *
 * The sibling is a saved journey from the moment it is inserted, so it is
 * stamped with the same summary `saveRecording` writes: a sibling inserted
 * with those columns NULL would take the pre-build fallback in
 * `listJourneySummaries` and be projected live on every list render for as
 * long as it existed, a fallback bounded by concurrent checkouts rather than
 * by legacy rows (#444 review round 2).
 *
 * Its window closes before its build for the reason `saveRecording`'s does:
 * `at` is the sibling's ended_at, so what is stamped here is what its own
 * page will project. The build reads the same recorded calls the parent did,
 * narrowed to the ones naming THIS root, so a sibling with barely any
 * evidence is stamped too: its title says there is no money yet and its step
 * counts say nothing settled.
 */
async function cutSibling(
  parent: JourneyRow,
  focusOrderId: string,
): Promise<void> {
  const at = nowIso();
  const id = `jr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const journey = await buildJourneyFor({
    ...parent,
    id,
    status: "saved",
    endedAt: at,
    savedAt: at,
    focusOrderId,
  });
  const db = await getDb();
  await db.execute({
    sql: `INSERT INTO journeys
            (id, recording_id, source, mode, status, started_at, ended_at,
             saved_at, focus_order_id, title, outcome, completed_steps,
             total_steps, failed_position)
          VALUES (?, ?, ?, ?, 'saved', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      id,
      parent.recordingId,
      parent.source,
      parent.mode,
      parent.startedAt,
      at,
      at,
      focusOrderId,
      ...summaryColumns(journey),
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
 * Everything one journey is built from, read in parallel. Read-only: the
 * focus a recording follows is stamped at ingest by the proxy (noteFocusOrder
 * from app/api/paypal), so a render never writes. When no ingest stamped one
 * yet, the focus is still derived in memory here (firstCreatedOrderId in
 * assemble); it simply is not persisted from the read path (#444 review).
 *
 * The two sequential steps are unavoidable and no more: the deliveries can
 * only be asked for once the ids they must name are known, and the payment
 * record can only be asked for once the order id is.
 */
export async function buildJourneyFor(row: JourneyRow): Promise<Journey> {
  return buildJourney(await journeyEvidenceFor(row));
}

/**
 * The recorded evidence a session row's journey is projected from. Exported
 * for the debugging session export (lib/debug-session.ts), which carries the
 * same evidence the page draws rather than a second read of its own.
 */
export async function journeyEvidenceFor(
  row: JourneyRow,
): Promise<JourneyEvidence> {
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

  return assemble({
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
}

/**
 * The evidence behind whatever /dashboard/journeys/<id> names: a journey id
 * first, then a recorded resource, delivery or call id. A discarded recording
 * resolves to nothing, because keeping it readable would make "discard" mean
 * "hide". One rule for the page and the debugging session export, so a
 * developer can only ever export the journey they are looking at.
 */
export async function resolveJourneyEvidence(
  id: string,
): Promise<JourneyEvidence | null> {
  const row = await getJourneyRow(id);
  if (row) return row.status === "discarded" ? null : journeyEvidenceFor(row);
  return journeyEvidenceForResource(id);
}

/**
 * The evidence for a journey built from one recorded resource id, with no
 * session behind it.
 *
 * The way into a journey from the records a developer is already reading: an
 * API request row, a payment, a webhook delivery (#447 task 9). It claims
 * nothing a session would claim, so its source is `unknown`, and its guide is
 * five steps rather than six: PayPal Emulator was not listening, and a step cannot be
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
 *   an id only a     the same rules, read from the deliveries that named it
 *   delivery named   (journeyEvidenceFromDeliveries, #1370)
 *
 * Returns null when nothing was recorded for that id, which is the honest
 * answer resolveJourneyEvidence turns into a 404 rather than an empty story.
 */
export async function journeyEvidenceForResource(
  resourceId: string,
  /* Ids already followed on the way here. A delivery names an order, and
     that order is the better story; but a delivery that names its own
     transmission id, or two deliveries that name each other, would
     otherwise recurse without bound. This is the visited path that stops
     that, checked before every hop (#444 review). */
  followed: readonly string[] = [],
): Promise<JourneyEvidence | null> {
  const trimmed = resourceId.trim();
  if (!trimmed || trimmed.length > MAX_SEED_ID_LENGTH) return null;

  const [kinds, seedPage, delivery, call, offline] = await Promise.all([
    resourceKindsForId(trimmed),
    getApiLogPage(
      { resource: trimmed },
      { limit: MAX_JOURNEY_CALLS, offset: 0 },
    ),
    getEvent(trimmed),
    getApiLogById(trimmed),
    /* Resolved once here so the delivery seed below and
       journeyEvidenceFromDeliveries say the same mode; the call paths take
       theirs from the calls. */
    isOffline(),
  ]);

  /* A delivery, seeded by its transmission id. When its payload named an
     order, the order is the better story and the delivery is part of it;
     when it named something else, the delivery IS the story, on the trace
     with every attempt to forward it (#1393). Follow the order once only:
     not to itself, and not back to an order already followed, so the hop
     cannot loop. An order with no evidence of its own still resolves, from
     this very delivery (journeyEvidenceFromDeliveries, #1370), so the only
     hop that leads nowhere is an order id the store refuses to read (over
     MAX_SEED_ID_LENGTH). That one falls through to the delivery alone rather
     than 404-ing a delivery PayPal Emulator does hold. */
  if (seedPage.logs.length === 0 && delivery) {
    const orderFromDelivery = delivery.relatedOrderId?.trim();
    if (
      orderFromDelivery &&
      orderFromDelivery !== trimmed &&
      !followed.includes(orderFromDelivery)
    ) {
      const fromOrder = await journeyEvidenceForResource(orderFromDelivery, [
        ...followed,
        trimmed,
      ]);
      if (fromOrder) return fromOrder;
    }
    /* No call recorded which target answered, so the mode is the store this
       delivery was read from: each mode keeps its own database (#1395). */
    return inspected({
      root: { kind: "webhook", id: trimmed, label: rootLabel("webhook") },
      logs: [],
      startedAt: delivery.receivedAt,
      mode: offline ? "offline" : "sandbox",
      deliveries: [delivery],
    });
  }

  /* One recorded call, seeded by its own id. Reached only when the id is not
     a resource and not a delivery, which is the case that linked to nothing:
     a token exchange, or a create the target refused before minting an id.
     The story starts when the call went out, createdAt - durationMs, as a
     resource's story below does: the proxy stamps createdAt after the answer,
     and starting there would put the call's "Sent at 0 ms" on the moment it
     was recorded (#1398). */
  if (seedPage.logs.length === 0 && call) {
    return inspected({
      root: { kind: "request", id: trimmed, label: rootLabel("request") },
      logs: [call],
      startedAt: new Date(
        Date.parse(call.createdAt) - call.durationMs,
      ).toISOString(),
      mode: call.target === "emulator" ? "offline" : "sandbox",
      /* A call id is not a field any payload links a delivery by. */
      deliveries: [],
    });
  }

  if (seedPage.logs.length === 0) {
    return journeyEvidenceFromDeliveries(trimmed, followed, offline);
  }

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
     checkout. It keeps the trace, the resource map and the evidence, and
     its trace holds the deliveries that named it as well as its calls
     (#1393). With no focus order assemble would ask for no delivery at all,
     so they are read here, with the same three-column read an id only a
     delivery named uses.

     The story starts at the earlier of the first call's start and the first
     delivery. A call's start is createdAt - durationMs, when it went out,
     and the trace places every call there (inspectRecords in
     lib/journey-model.ts): the proxy stamps createdAt after the answer
     (recordApiCall in lib/api-log-record.ts), while the emulator stamps a
     delivery the call caused with the call still in flight (emitWebhook in
     lib/emulator/events.ts, fired from inside the handler). Measured on the
     e2e server, a subscription's BILLING.SUBSCRIPTION.CREATED landed 1 to
     15 ms before its POST's createdAt. Read on one footing, a delivery
     inside any call's window sorts after that call, and one that arrived
     before every call starts the story. The earliest start over all the
     calls, not the first recorded call's: a slower call can be recorded
     later and have gone out first. */
  const ownKind = kinds[0];
  if (!orderId && ownKind) {
    const ordered = byCreatedAt(seedPage.logs);
    const deliveries = await getEventsNamingId(trimmed, MAX_JOURNEY_DELIVERIES);
    const firstDelivery = deliveries[0];
    const startedAtMs = Math.min(
      ...ordered.map((log) => Date.parse(log.createdAt) - log.durationMs),
      ...(firstDelivery ? [Date.parse(firstDelivery.receivedAt)] : []),
    );
    return inspected({
      root: { kind: ownKind, id: trimmed, label: rootLabel(ownKind) },
      logs: ordered,
      startedAt: new Date(startedAtMs).toISOString(),
      mode: ordered.every((log) => log.target === "emulator")
        ? "offline"
        : "sandbox",
      deliveries,
    });
  }

  /* With the order known, read the whole checkout rather than only the calls
     that named the seed: a journey opened from a capture should still show
     the create that minted its order. */
  const orderPage =
    orderId && orderId !== trimmed
      ? await getApiLogPage(
          { resource: orderId },
          { limit: MAX_JOURNEY_CALLS, offset: 0 },
        )
      : { logs: [], total: 0 };

  const byId = new Map<string, ApiLogEntry>();
  for (const log of [...seedPage.logs, ...orderPage.logs]) {
    byId.set(log.id, log);
  }
  /* seedPage and orderPage are each read at MAX_JOURNEY_CALLS, so the merge
     can hold up to twice that. Slice back to the one bound the header
     documents, keeping the OLDEST calls: a journey reads forward from the
     create it opens on, so the tail is what a 400-row merge can afford to
     drop (#444 review). */
  const logs = byCreatedAt([...byId.values()]).slice(0, MAX_JOURNEY_CALLS);
  const first = logs[0];
  if (!first) return null;

  /* The refs assemble needs are already in hand: seedRefs, and the order
     page's own. Combined here so assemble does not re-read the seed ids it
     already looked up, which was a superset lookup on every inspector open
     (#444 review). */
  const refs = orderPage.logs.length
    ? {
        ...seedRefs,
        ...(await getResourceRefsForLogs(orderPage.logs.map((log) => log.id))),
      }
    : seedRefs;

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
    refs,
  });
}

/**
 * The Resources kind a delivery's `resource_type` names, for the types the
 * inspector has a story for. Written as PayPal sends it (and as
 * lib/emulator/events.ts emits it): an order is `checkout-order`, an invoice
 * `invoices`, and a payout either its batch or its item. A type missing here
 * (`sale`, `payment-token`) is one no journey root describes.
 */
const DELIVERED_KINDS: Readonly<Record<string, ResourceKind>> = {
  "checkout-order": "order",
  authorization: "authorization",
  capture: "capture",
  refund: "refund",
  subscription: "subscription",
  invoices: "invoice",
  payouts: "payout",
  payouts_item: "payout",
  dispute: "dispute",
};

/**
 * The journey for an id no recorded call named, read from the deliveries
 * whose payload did (#1370).
 *
 * The webhook drawer offers Inspect journey for every id a payload named,
 * and a delivery is a record: a seeded or simulated delivery, or one that
 * arrived from PayPal for a checkout your app sent straight to PayPal, names
 * an order, a capture or a subscription PayPal Emulator never saw a call
 * for. Answering 404 for those said PayPal Emulator had seen nothing, which
 * the delivery on screen contradicted. The same seed rules apply, each read
 * from the column the payload named the id in:
 *
 *   an order              the checkout, with the deliveries that named it
 *                         and the payment record for that order
 *   a capture, an         the checkout its delivery names in
 *   authorization, a      `related_order_id`, as the call path follows a
 *   refund                capture's supplementary_data
 *   any other kind        its own story: the deliveries that named it, with
 *                         no checkout guide over them
 *   a kind with no root   the subscription or order its payload names, else
 *   (a sale)              the earliest delivery that named it
 *
 * Every hop checks `followed`, so two deliveries naming each other cannot
 * recurse. Returns null when no delivery named the id either.
 */
async function journeyEvidenceFromDeliveries(
  id: string,
  followed: readonly string[],
  /* isOffline(), read by the caller with its own lookups. */
  offline: boolean,
): Promise<JourneyEvidence | null> {
  const named = await getEventsNamingId(id, MAX_JOURNEY_DELIVERIES);
  const earliest = named[0];
  if (!earliest) return null;
  /* No call recorded which target answered, so the mode is the store these
     deliveries were read from: each mode keeps its own database. */
  const mode: JourneyMode = offline ? "offline" : "sandbox";
  const session = {
    id,
    /* No recording stamped anything here. See journeyEvidenceForResource. */
    recordingId: "",
    source: "unknown",
    mode,
    status: "inspected",
    startedAt: earliest.receivedAt,
  } satisfies JourneySession;

  const about = named.filter((event) => event.resourceId === id);
  const kind: ResourceKind | undefined = named.some(
    (event) => event.relatedOrderId === id,
  )
    ? "order"
    : named.some((event) => event.relatedSubscriptionId === id)
      ? "subscription"
      : about
          .map((event) => DELIVERED_KINDS[event.resourceType ?? ""])
          .find((candidate) => candidate !== undefined);

  if (kind === "order") {
    return assemble({
      session: { ...session, focusOrderId: id },
      logs: [],
      resolvedRoots: [],
      refs: {},
    });
  }

  /* The one hop a payload names explicitly. Taken for the kinds whose
     story IS a checkout or a subscription, and never to an id already on
     the path, so a hop that leads nowhere falls through to this id's own
     story rather than looping or 404-ing a record PayPal Emulator holds. */
  const paymentKind =
    kind === "capture" || kind === "authorization" || kind === "refund";
  if (paymentKind || kind === undefined) {
    const next = about
      .flatMap((event) => [
        event.relatedOrderId?.trim(),
        kind === undefined ? event.relatedSubscriptionId?.trim() : undefined,
      ])
      .find(
        (candidate): candidate is string =>
          !!candidate && candidate !== id && !followed.includes(candidate),
      );
    if (next) {
      const hop = await journeyEvidenceForResource(next, [...followed, id]);
      if (hop) return hop;
    }
  }

  if (kind !== undefined) {
    return inspected({
      root: { kind, id, label: rootLabel(kind) },
      logs: [],
      startedAt: earliest.receivedAt,
      mode,
      deliveries: named,
    });
  }
  /* A resource no journey root describes, whose payload named nothing to
     follow: the delivery that named it is the story, as a delivery that
     names no order is (the transmission id seed above). It is already in
     hand, so it goes on the trace as read rather than being looked up again
     by its id, which would read it back without the delivery itself. */
  return inspected({
    root: { kind: "webhook", id: earliest.id, label: rootLabel("webhook") },
    logs: [],
    startedAt: earliest.receivedAt,
    mode,
    deliveries: [earliest],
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
  /* The deliveries that named the root, read by the caller. Required: a
     root that is not a checkout has no focus order, so assemble's own read
     would ask for none and the trace would silently drop them (#1393). */
  deliveries: readonly ReceivedEvent[];
}): Promise<JourneyEvidence> {
  const { root, logs, startedAt, mode, deliveries } = input;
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
    deliveries,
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
  /* The resource links for these logs, when the caller already read them.
     Absent, assemble reads them itself, which is what the recording build
     does (buildJourneyFor has no refs in hand). */
  refs?: Record<string, ResourceRef[]>;
  /* The deliveries, when the caller already read them: with no focus order
     (an id only a delivery named, or a root that is not a checkout) the
     read below asks for no id at all. */
  deliveries?: readonly ReceivedEvent[];
}): Promise<JourneyEvidence> {
  const { session, logs: inWindow, resolvedRoots, root } = input;
  const [refs, proxyBase, offline, apiBase] = await Promise.all([
    input.refs ?? getResourceRefsForLogs(inWindow.map((log) => log.id)),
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
    ...(log.credentialKind ? { credentialKind: log.credentialKind } : {}),
    createdAt: log.createdAt,
    requestHeaders: log.requestHeaders,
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
    input.deliveries
      ? Promise.resolve(input.deliveries)
      : namedIds.size > 0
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
      headers: event.headers,
    }));

  const forwardUrl = getForwardUrl();
  return {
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
