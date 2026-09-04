import "server-only";

import type { Row } from "@libsql/client";
import { getDb } from "./db";
import { parseEnum, parseJson } from "./row-parse";
import type { OrderTracker } from "@/types";

/**
 * Shipment trackers added to captured orders — the store behind
 * `POST /v2/checkout/orders/{id}/track` and its PATCH.
 * https://developer.paypal.com/docs/api/orders/v2/#orders_track
 *
 * A tracker is identified by the capture it ships and the tracking number,
 * which is exactly what PayPal's tracker id is made of, so the pair is this
 * table's primary key: re-posting the same pair is the SAME tracker (PayPal
 * answers such a repeat 200 rather than 201), never a second one.
 *
 * Trackers matter beyond shipping: PayPal's Seller Protection covers an Item
 * Not Received claim only when the merchant can show proof of shipment or
 * delivery, so the presence of a tracker is what moves a capture's
 * `seller_protection` to ELIGIBLE (lib/emulator/wire.ts, sellerProtection).
 */

const TRACKER_STATUSES = ["SHIPPED", "CANCELLED"] as const;

const COLUMNS =
  "id, order_id, capture_id, tracking_number, carrier, carrier_name_other, " +
  "status, notify_payer, items, created_at, updated_at";

/** PayPal's tracker id: the capture id and the tracking number, joined. */
export function trackerIdFor(
  captureId: string,
  trackingNumber: string,
): string {
  return `${captureId}-${trackingNumber}`;
}

function rowToTracker(row: Row): OrderTracker {
  const other = row.carrier_name_other;
  return {
    id: String(row.id),
    orderId: String(row.order_id),
    captureId: String(row.capture_id),
    trackingNumber: String(row.tracking_number),
    carrier: String(row.carrier),
    ...(other ? { carrierNameOther: String(other) } : {}),
    status: parseEnum(row.status, TRACKER_STATUSES, "SHIPPED"),
    notifyPayer: Number(row.notify_payer) === 1,
    items: parseJson<Array<Record<string, unknown>>>(row.items, []),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/** Insert or replace one tracker (keyed by capture id + tracking number). */
export async function upsertTracker(tracker: OrderTracker): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `INSERT OR REPLACE INTO order_trackers (${COLUMNS})
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      tracker.id,
      tracker.orderId,
      tracker.captureId,
      tracker.trackingNumber,
      tracker.carrier,
      tracker.carrierNameOther ?? null,
      tracker.status,
      tracker.notifyPayer ? 1 : 0,
      JSON.stringify(tracker.items),
      tracker.createdAt,
      tracker.updatedAt,
    ],
  });
}

/** One order's trackers, oldest first (uses idx_ot_order). */
export async function getTrackersForOrder(
  orderId: string,
): Promise<OrderTracker[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${COLUMNS} FROM order_trackers
           WHERE order_id = ? ORDER BY created_at ASC, id ASC`,
    args: [orderId],
  });
  return result.rows.map(rowToTracker);
}

export async function getTrackerById(id: string): Promise<OrderTracker | null> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${COLUMNS} FROM order_trackers WHERE id = ? LIMIT 1`,
    args: [id],
  });
  const row = result.rows[0];
  return row ? rowToTracker(row) : null;
}

/**
 * True when this capture has at least one tracker that is still SHIPPED —
 * the proof-of-shipment condition PayPal's Item Not Received protection
 * needs. A cancelled tracker proves nothing, so it does not count.
 */
export async function captureHasShipment(captureId: string): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT 1 FROM order_trackers
           WHERE capture_id = ? AND status = 'SHIPPED' LIMIT 1`,
    args: [captureId],
  });
  return result.rows.length > 0;
}

export async function clearTrackers(): Promise<void> {
  const db = await getDb();
  await db.execute(`DELETE FROM order_trackers`);
}
