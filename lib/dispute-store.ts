import "server-only";

import type { Row } from "@libsql/client";
import { getDb } from "./db";
import type {
  Dispute,
  DisputeOutcome,
  DisputeReason,
  DisputeStage,
  DisputeStatus,
} from "@/types";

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

function parseEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  const s = String(value);
  return (allowed as readonly string[]).includes(s) ? (s as T) : fallback;
}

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
    amount: Number(row.amount),
    currency: String(row.currency),
    customer: String(row.customer),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

const COLUMNS =
  "id, transaction_id, order_id, reason, status, life_cycle_stage, outcome, amount, currency, customer, created_at, updated_at";

export async function insertDispute(dispute: Dispute): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `INSERT OR REPLACE INTO disputes
            (${COLUMNS})
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      dispute.id,
      dispute.transactionId,
      dispute.orderId,
      dispute.reason,
      dispute.status,
      dispute.lifeCycleStage,
      dispute.outcome ?? null,
      dispute.amount,
      dispute.currency,
      dispute.customer,
      dispute.createdAt,
      dispute.updatedAt,
    ],
  });
}

/**
 * Disputes, most recently updated first (uses idx_disp_updated_at).
 *
 * `limit` is a SQL LIMIT, not a slice: the page shows a bounded list and
 * takes its headline figures from countDisputes() instead of from the rows.
 * A negative limit is unbounded — same convention as getSyncedPayments.
 */
export async function getDisputes(limit = -1): Promise<Dispute[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${COLUMNS} FROM disputes
          ORDER BY updated_at DESC LIMIT ?`,
    args: [limit],
  });
  return result.rows.map(rowToDispute);
}

/**
 * How many disputes are on file, and how many still need a response —
 * counted over the WHOLE table, so the headline stays right however few rows
 * the page lists.
 */
export async function countDisputes(): Promise<{
  total: number;
  open: number;
}> {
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

/** Resolve or advance a dispute. */
export async function updateDispute(
  id: string,
  changes: {
    status: DisputeStatus;
    lifeCycleStage?: DisputeStage;
    outcome?: DisputeOutcome;
  },
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE disputes
          SET status = ?,
              life_cycle_stage = COALESCE(?, life_cycle_stage),
              outcome = COALESCE(?, outcome),
              updated_at = ?
          WHERE id = ?`,
    args: [
      changes.status,
      changes.lifeCycleStage ?? null,
      changes.outcome ?? null,
      new Date().toISOString(),
      id,
    ],
  });
}

export async function clearDisputes(): Promise<void> {
  const db = await getDb();
  await db.execute(`DELETE FROM disputes`);
}
