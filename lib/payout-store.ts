import "server-only";

import type { Row } from "@libsql/client";
import { getDb } from "./db";
import { parseEnum } from "./row-parse";
import type {
  PayoutBatch,
  PayoutBatchStatus,
  PayoutItem,
  PayoutItemStatus,
} from "@/types";
import { nowIso } from "@/lib/now";

/**
 * Payout store — offline-emulated Payouts v1 batches and their items.
 *
 * Two tables, not one with a JSON column: PayPal addresses a single item
 * directly (`GET /v1/payments/payouts-item/{payout_item_id}` and its cancel),
 * so an item has to be findable without knowing its batch. Every read that
 * returns a batch hydrates its items in the same call — a batch with no items
 * is not a thing PayPal ever reports, and leaving them lazily-loaded would
 * only invite a page to render a batch total with an empty item list under it.
 *
 * Payouts only exist offline (Studio's sync does not mirror them), so these
 * rows are emulator artifacts and are wiped with the rest of the offline data.
 */

const BATCH_STATUSES: readonly PayoutBatchStatus[] = [
  "PENDING",
  "PROCESSING",
  "SUCCESS",
  "DENIED",
];

const ITEM_STATUSES: readonly PayoutItemStatus[] = [
  "PENDING",
  "SUCCESS",
  "FAILED",
  "BLOCKED",
  "UNCLAIMED",
  "RETURNED",
];

const RECIPIENT_TYPES = ["EMAIL", "PHONE", "PAYPAL_ID"] as const;

const BATCH_COLUMNS =
  "id, status, sender_batch_id, email_subject, amount, currency, fees, " +
  "created_at, updated_at, completed_at";

const ITEM_COLUMNS =
  "id, batch_id, status, amount, currency, receiver, recipient_type, " +
  "sender_item_id, note, transaction_id, error_name, created_at, updated_at";

function rowToItem(row: Row): PayoutItem {
  const note = row.note ? String(row.note) : undefined;
  const transactionId = row.transaction_id
    ? String(row.transaction_id)
    : undefined;
  const errorName = row.error_name ? String(row.error_name) : undefined;
  return {
    id: String(row.id),
    batchId: String(row.batch_id),
    status: parseEnum(row.status, ITEM_STATUSES, "PENDING"),
    amount: Number(row.amount),
    currency: String(row.currency),
    receiver: String(row.receiver),
    recipientType: parseEnum(row.recipient_type, RECIPIENT_TYPES, "EMAIL"),
    senderItemId: String(row.sender_item_id),
    ...(note ? { note } : {}),
    ...(transactionId ? { transactionId } : {}),
    ...(errorName ? { errorName } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowToBatch(row: Row, items: PayoutItem[]): PayoutBatch {
  const emailSubject = row.email_subject
    ? String(row.email_subject)
    : undefined;
  const completedAt = row.completed_at ? String(row.completed_at) : undefined;
  return {
    id: String(row.id),
    status: parseEnum(row.status, BATCH_STATUSES, "PENDING"),
    senderBatchId: String(row.sender_batch_id),
    ...(emailSubject ? { emailSubject } : {}),
    amount: Number(row.amount),
    currency: String(row.currency),
    fees: Number(row.fees),
    items,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(completedAt ? { completedAt } : {}),
  };
}

/** Write a batch and its items together — one batch is never half-stored. */
export async function insertPayoutBatch(batch: PayoutBatch): Promise<void> {
  const db = await getDb();
  await db.batch(
    [
      {
        sql: `INSERT OR REPLACE INTO payout_batches
                (${BATCH_COLUMNS})
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          batch.id,
          batch.status,
          batch.senderBatchId,
          batch.emailSubject ?? null,
          batch.amount,
          batch.currency,
          batch.fees,
          batch.createdAt,
          batch.updatedAt,
          batch.completedAt ?? null,
        ],
      },
      ...batch.items.map((item) => ({
        sql: `INSERT OR REPLACE INTO payout_items
                (${ITEM_COLUMNS})
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          item.id,
          item.batchId,
          item.status,
          item.amount,
          item.currency,
          item.receiver,
          item.recipientType,
          item.senderItemId,
          item.note ?? null,
          item.transactionId ?? null,
          item.errorName ?? null,
          item.createdAt,
          item.updatedAt,
        ],
      })),
    ],
    "write",
  );
}

/** Every item of one batch, in the order they were submitted. */
async function itemsForBatch(batchId: string): Promise<PayoutItem[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${ITEM_COLUMNS} FROM payout_items
          WHERE batch_id = ? ORDER BY sender_item_id, id`,
    args: [batchId],
  });
  return result.rows.map(rowToItem);
}

/**
 * Payout batches, newest first, each with its items. `limit` is a SQL LIMIT
 * on the BATCHES — same convention as the other stores; a negative limit is
 * unbounded.
 *
 * The items come back in one query for the whole page rather than one per
 * batch: a payouts list is the exact shape that turns into N+1 reads, and the
 * grouping is three lines here.
 */
export async function getPayoutBatches(limit = -1): Promise<PayoutBatch[]> {
  const db = await getDb();
  const batches = await db.execute({
    sql: `SELECT ${BATCH_COLUMNS} FROM payout_batches
          ORDER BY created_at DESC LIMIT ?`,
    args: [limit],
  });
  if (batches.rows.length === 0) return [];

  const ids = batches.rows.map((row) => String(row.id));
  const items = await db.execute({
    sql: `SELECT ${ITEM_COLUMNS} FROM payout_items
          WHERE batch_id IN (${ids.map(() => "?").join(", ")})
          ORDER BY sender_item_id, id`,
    args: ids,
  });
  const byBatch = new Map<string, PayoutItem[]>();
  for (const row of items.rows) {
    const item = rowToItem(row);
    const list = byBatch.get(item.batchId);
    if (list) list.push(item);
    else byBatch.set(item.batchId, [item]);
  }

  return batches.rows.map((row) =>
    rowToBatch(row, byBatch.get(String(row.id)) ?? []),
  );
}

export async function getPayoutBatchById(
  id: string,
): Promise<PayoutBatch | null> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${BATCH_COLUMNS} FROM payout_batches WHERE id = ? LIMIT 1`,
    args: [id],
  });
  const row = result.rows[0];
  return row ? rowToBatch(row, await itemsForBatch(id)) : null;
}

/** A batch by the SENDER's own id — PayPal's 30-day duplicate guard. */
export async function getPayoutBatchBySenderBatchId(
  senderBatchId: string,
): Promise<PayoutBatch | null> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${BATCH_COLUMNS} FROM payout_batches
          WHERE sender_batch_id = ? ORDER BY created_at DESC LIMIT 1`,
    args: [senderBatchId],
  });
  const row = result.rows[0];
  return row ? rowToBatch(row, await itemsForBatch(String(row.id))) : null;
}

export async function getPayoutItemById(
  id: string,
): Promise<PayoutItem | null> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${ITEM_COLUMNS} FROM payout_items WHERE id = ? LIMIT 1`,
    args: [id],
  });
  const row = result.rows[0];
  return row ? rowToItem(row) : null;
}

/** How many batches are on file, and how much has actually been paid out. */
export async function countPayouts(): Promise<{
  batches: number;
  pending: number;
  paidOut: number;
}> {
  const db = await getDb();
  const [batches, items] = await Promise.all([
    db.execute(
      `SELECT COUNT(*) AS total,
              COUNT(CASE WHEN status IN ('PENDING','PROCESSING') THEN 1 END) AS pending
         FROM payout_batches`,
    ),
    db.execute(
      `SELECT COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN amount END), 0) AS paid
         FROM payout_items`,
    ),
  ]);
  return {
    batches: Number(batches.rows[0]?.total ?? 0),
    pending: Number(batches.rows[0]?.pending ?? 0),
    paidOut: Number(items.rows[0]?.paid ?? 0),
  };
}

/**
 * Advance a batch's own status (and, on a terminal one, its completion time
 * and the payouts fee production only populates once processing starts).
 */
export async function updatePayoutBatch(
  id: string,
  changes: {
    status: PayoutBatchStatus;
    fees?: number;
    completedAt?: string;
  },
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE payout_batches
            SET status = ?,
                fees = COALESCE(?, fees),
                completed_at = COALESCE(?, completed_at),
                updated_at = ?
          WHERE id = ?`,
    args: [
      changes.status,
      changes.fees ?? null,
      changes.completedAt ?? null,
      nowIso(),
      id,
    ],
  });
}

/** Move one item, recording the transaction id or the error PayPal reports. */
export async function updatePayoutItem(
  id: string,
  changes: {
    status: PayoutItemStatus;
    transactionId?: string;
    errorName?: string;
  },
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE payout_items
            SET status = ?,
                transaction_id = COALESCE(?, transaction_id),
                error_name = COALESCE(?, error_name),
                updated_at = ?
          WHERE id = ?`,
    args: [
      changes.status,
      changes.transactionId ?? null,
      changes.errorName ?? null,
      nowIso(),
      id,
    ],
  });
}

export async function clearPayouts(): Promise<void> {
  const db = await getDb();
  await db.batch(
    [`DELETE FROM payout_items`, `DELETE FROM payout_batches`],
    "write",
  );
}
