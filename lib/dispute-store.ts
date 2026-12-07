import "server-only";

import type { Row } from "@libsql/client";
import { getDb } from "./db";
import { clampPage } from "./paging";
import { parseEnum } from "./row-parse";
import type {
  Dispute,
  DisputeActivity,
  DisputeActor,
  DisputeDocument,
  DisputeOfferEvent,
  DisputeOfferType,
  DisputeOutcome,
  DisputeReason,
  DisputeStage,
  DisputeStatus,
} from "@/types";
import { nowIso } from "@/lib/now";
import { BASE36_CHARS, randomId } from "@/lib/emulator/wire";

/**
 * Dispute store — offline-simulated Customer Disputes v1 records.
 * Disputes only exist offline (real dispute sync isn't supported yet), so
 * every row here is an emulator artifact and is wiped with the other
 * offline data on reset / first real sync.
 */

const DISPUTE_REASONS: readonly DisputeReason[] = [
  "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
  "MERCHANDISE_OR_SERVICE_NOT_AS_DESCRIBED",
  "UNAUTHORISED",
  "CREDIT_NOT_PROCESSED",
  "DUPLICATE_TRANSACTION",
  "INCORRECT_AMOUNT",
  "OTHER",
];
const DISPUTE_STATUSES: readonly DisputeStatus[] = [
  "WAITING_FOR_SELLER_RESPONSE",
  "WAITING_FOR_BUYER_RESPONSE",
  "UNDER_REVIEW",
  "RESOLVED",
];
const DISPUTE_STAGES: readonly DisputeStage[] = ["INQUIRY", "CHARGEBACK"];
const DISPUTE_OUTCOMES: readonly DisputeOutcome[] = [
  "RESOLVED_BUYER_FAVOUR",
  "RESOLVED_SELLER_FAVOUR",
];

export function isDisputeReason(value: unknown): value is DisputeReason {
  return (
    typeof value === "string" &&
    (DISPUTE_REASONS as readonly string[]).includes(value)
  );
}

function rowToDispute(row: Row): Dispute {
  const outcome = row.outcome ? String(row.outcome) : undefined;
  return {
    id: String(row.id),
    transactionId: String(row.transaction_id),
    orderId: String(row.order_id),
    reason: parseEnum(row.reason, DISPUTE_REASONS, "OTHER"),
    status: parseEnum(row.status, DISPUTE_STATUSES, "UNDER_REVIEW"),
    lifeCycleStage: parseEnum(row.life_cycle_stage, DISPUTE_STAGES, "INQUIRY"),
    outcome: outcome
      ? parseEnum(outcome, DISPUTE_OUTCOMES, "RESOLVED_SELLER_FAVOUR")
      : undefined,
    refundedAmount:
      row.refunded_amount == null ? undefined : Number(row.refunded_amount),
    amount: Number(row.amount),
    currency: String(row.currency),
    customer: String(row.customer),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

const COLUMNS =
  "id, transaction_id, order_id, reason, status, life_cycle_stage, outcome, refunded_amount, amount, currency, customer, created_at, updated_at";

export async function insertDispute(dispute: Dispute): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `INSERT OR REPLACE INTO disputes
            (${COLUMNS})
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      dispute.id,
      dispute.transactionId,
      dispute.orderId,
      dispute.reason,
      dispute.status,
      dispute.lifeCycleStage,
      dispute.outcome ?? null,
      dispute.refundedAmount ?? null,
      dispute.amount,
      dispute.currency,
      dispute.customer,
      dispute.createdAt,
      dispute.updatedAt,
    ],
  });
}

/**
 * Disputes, most recently updated first (uses idx_disp_updated_at). The id
 * breaks an updated_at tie, so a row can never appear on two pages or on
 * none: every action stamps updated_at with a millisecond clock, and two in
 * one tick would otherwise sort however the index yields equal keys.
 *
 * `limit` is a SQL LIMIT, not a slice: the page shows a bounded list and
 * takes its headline figures from countDisputes() instead of from the rows.
 * A negative limit is unbounded — same convention as getSyncedPayments.
 * `offset` skips that many rows first, so a caller pages with countDisputes
 * as the total, the same pair getInvoices and countInvoices form.
 */
export async function getDisputes(limit = -1, offset = 0): Promise<Dispute[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${COLUMNS} FROM disputes
          ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
    args: [limit, offset],
  });
  return result.rows.map(rowToDispute);
}

export interface DisputesPage extends DisputeCounts {
  disputes: Dispute[];
  /** The page served: the one asked for, clamped to 1 through the last. */
  page: number;
}

/**
 * One page of disputes, most recently updated first, with the whole-table
 * counts beside it.
 *
 * Counted before it is read so the page can be clamped: a `?page=` past the
 * end (a stale link, or disputes cleared since) serves the last page rather
 * than the empty state under a non-zero total (#533). The same count is the
 * page's headline, so "awaiting a response" never becomes "rows on this
 * page": two reads, whatever page is asked for.
 */
export async function getDisputesPage(
  page: number,
  pageSize: number,
): Promise<DisputesPage> {
  const counts = await countDisputes();
  const { page: served } = clampPage(page, counts.total, pageSize);
  return {
    ...counts,
    disputes: await getDisputes(pageSize, (served - 1) * pageSize),
    page: served,
  };
}

export interface DisputeCounts {
  total: number;
  /** Disputes not yet RESOLVED: the ones still needing a response. */
  open: number;
}

/**
 * How many disputes are on file, and how many still need a response —
 * counted over the WHOLE table, so the headline stays right however few rows
 * the page lists.
 */
export async function countDisputes(): Promise<DisputeCounts> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT COUNT(*) AS total,
            COUNT(CASE WHEN status != 'RESOLVED' THEN 1 END) AS open
       FROM disputes`,
  );
  const row = result.rows[0];
  return { total: Number(row?.total ?? 0), open: Number(row?.open ?? 0) };
}

export async function getDisputeById(id: string): Promise<Dispute | null> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${COLUMNS} FROM disputes WHERE id = ? LIMIT 1`,
    args: [id],
  });
  const row = result.rows[0];
  return row ? rowToDispute(row) : null;
}

/**
 * Advance a dispute: any of status, stage and outcome, whichever the
 * transition changes. A transition that only moves the lifecycle stage (an
 * escalation) leaves the status alone, and vice versa — COALESCE keeps the
 * stored value for every field the caller omits.
 */
export async function updateDispute(
  id: string,
  changes: {
    status?: DisputeStatus;
    lifeCycleStage?: DisputeStage;
    outcome?: DisputeOutcome;
    refundedAmount?: number;
  },
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE disputes
          SET status           = COALESCE(?, status),
              life_cycle_stage = COALESCE(?, life_cycle_stage),
              outcome          = COALESCE(?, outcome),
              refunded_amount  = COALESCE(?, refunded_amount),
              updated_at       = ?
          WHERE id = ?`,
    args: [
      changes.status ?? null,
      changes.lifeCycleStage ?? null,
      changes.outcome ?? null,
      changes.refundedAmount ?? null,
      nowIso(),
      id,
    ],
  });
}

// ─── Dispute history: messages, evidence, offers ─────────────────────────────
//
// Append-only. The wire dispute reads the whole history every time it is
// built (`messages`, `evidences`, `offer.history`), so these rows are the
// dispute's detail and the `disputes` row is only its current state.

const ACTIVITY_ACTORS: readonly DisputeActor[] = ["BUYER", "SELLER"];
const ACTIVITY_KINDS = ["MESSAGE", "EVIDENCE", "OFFER"] as const;
const OFFER_EVENTS: readonly DisputeOfferEvent[] = [
  "PROPOSED",
  "ACCEPTED",
  "DENIED",
];
const OFFER_TYPES: readonly DisputeOfferType[] = [
  "REFUND",
  "REFUND_WITH_RETURN",
  "REFUND_WITH_REPLACEMENT",
  "REPLACEMENT_WITHOUT_REFUND",
];

/** Append one history entry. `at` is the caller's timestamp, not now(). */
export async function addDisputeActivity(
  disputeId: string,
  activity: DisputeActivity,
): Promise<void> {
  const db = await getDb();
  const { kind, actor, stage, at, ...payload } = activity;
  await db.execute({
    sql: `INSERT INTO dispute_activity
            (id, dispute_id, kind, actor, stage, created_at, payload)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [
      // Ordered by time, unique per entry: two messages posted in the same
      // millisecond still land as two rows.
      `${disputeId}-${at}-${randomId(6, BASE36_CHARS)}`,
      disputeId,
      kind,
      actor,
      stage,
      at,
      JSON.stringify(payload),
    ],
  });
}

function rowToActivity(row: Row): DisputeActivity {
  const kind = parseEnum(row.kind, ACTIVITY_KINDS, "MESSAGE");
  const base = {
    actor: parseEnum(row.actor, ACTIVITY_ACTORS, "SELLER"),
    stage: parseEnum(row.stage, DISPUTE_STAGES, "INQUIRY"),
    at: String(row.created_at),
  };
  const payload = parsePayload(row.payload);

  if (kind === "EVIDENCE") {
    return {
      ...base,
      kind: "EVIDENCE",
      evidenceType: String(payload.evidenceType ?? "OTHER"),
      ...(typeof payload.notes === "string" ? { notes: payload.notes } : {}),
      trackingInfo: trackingInfoFrom(payload.trackingInfo),
      refundIds: Array.isArray(payload.refundIds)
        ? payload.refundIds.map(String)
        : [],
      documents: documentsFrom(payload.documents),
    };
  }
  if (kind === "OFFER") {
    return {
      ...base,
      kind: "OFFER",
      eventType: parseEnum(payload.eventType, OFFER_EVENTS, "PROPOSED"),
      offerType: parseEnum(payload.offerType, OFFER_TYPES, "REFUND"),
      ...(payload.amount == null ? {} : { amount: Number(payload.amount) }),
      currency: String(payload.currency ?? "USD"),
      ...(typeof payload.note === "string" ? { note: payload.note } : {}),
    };
  }
  return {
    ...base,
    kind: "MESSAGE",
    content: String(payload.content ?? ""),
    documents: documentsFrom(payload.documents),
  };
}

/** A stored payload column as an object — `{}` when it is not one. */
function parsePayload(value: unknown): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(String(value ?? "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** The `evidence_info.tracking_info` entries a stored payload carries. */
function trackingInfoFrom(
  value: unknown,
): Array<{ carrierName: string; trackingNumber: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const info: Record<string, unknown> = entry;
    return typeof info.carrierName === "string" &&
      typeof info.trackingNumber === "string"
      ? [{ carrierName: info.carrierName, trackingNumber: info.trackingNumber }]
      : [];
  });
}

function documentsFrom(value: unknown): DisputeDocument[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const doc: Record<string, unknown> = entry;
    if (typeof doc.name !== "string") return [];
    return [
      {
        name: doc.name,
        size: Number(doc.size ?? 0),
        ...(typeof doc.contentType === "string"
          ? { contentType: doc.contentType }
          : {}),
      },
    ];
  });
}

/** One dispute's history, oldest first (uses idx_da_dispute). */
export async function getDisputeActivity(
  disputeId: string,
): Promise<DisputeActivity[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT kind, actor, stage, created_at, payload
            FROM dispute_activity
           WHERE dispute_id = ?
           ORDER BY created_at ASC, id ASC`,
    args: [disputeId],
  });
  return result.rows.map(rowToActivity);
}

/**
 * Which disputes have an offer still awaiting the buyer's answer.
 *
 * One query for the whole page: the Disputes table has to know which rows
 * may still be offered on (and which can be accepted on the buyer's behalf),
 * and asking per row would be a query per dispute. `true` means pending;
 * a dispute absent from the record has no outstanding offer.
 */
export async function getPendingOfferDisputes(): Promise<Record<string, true>> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT dispute_id, payload FROM dispute_activity
       WHERE kind = 'OFFER'
       ORDER BY created_at ASC, id ASC`,
  );
  // Last offer event per dispute wins — PROPOSED means unanswered.
  const latest: Record<string, string> = {};
  for (const row of result.rows) {
    latest[String(row.dispute_id)] = String(
      parsePayload(row.payload).eventType ?? "",
    );
  }
  const pending: Record<string, true> = {};
  for (const [disputeId, event] of Object.entries(latest)) {
    if (event === "PROPOSED") pending[disputeId] = true;
  }
  return pending;
}

/** Wipe every dispute AND its history — the two are one record. */
export async function clearDisputes(): Promise<void> {
  const db = await getDb();
  await db.batch(
    [`DELETE FROM disputes`, `DELETE FROM dispute_activity`],
    "write",
  );
}
