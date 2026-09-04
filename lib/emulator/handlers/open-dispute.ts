/**
 * The simulated dispute a buyer opens against a captured order.
 *
 * A leaf, not part of the Customer Disputes v1 surface: real buyers open
 * disputes, so PayPal has no create API to mirror. Studio opens them from
 * two places that must agree — the .79 magic amount inside a capture
 * (lib/emulator/handlers/orders.ts, payments.ts) and the Disputes page
 * (app/actions/dispute.ts) — which is why the writer lives here rather than
 * in either caller.
 */

import { insertDispute } from "@/lib/dispute-store";
import { emitWebhook } from "@/lib/emulator/events";
import { captureIdFor, randomId } from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";
import type { Dispute, DisputeReason, Order } from "@/types";
import { nowIso } from "@/lib/now";

/** Open a simulated dispute against a captured order and fire the webhook. */
export async function openDisputeForOrder(
  order: Order,
  reason: DisputeReason,
): Promise<Dispute> {
  const now = nowIso();
  const dispute: Dispute = {
    id: `PP-D-${randomId(8)}`,
    transactionId: captureIdFor(order.id),
    orderId: order.id,
    reason,
    status: "WAITING_FOR_SELLER_RESPONSE",
    lifeCycleStage: "INQUIRY",
    amount: order.amount,
    currency: order.currency,
    customer: order.customer,
    createdAt: now,
    updatedAt: now,
  };
  await insertDispute(dispute);

  // Awaited (not fire-and-forget): journey scripts depend on strict event
  // ordering, and callers that don't care simply .catch() the promise.
  await emitWebhook(WEBHOOK_EVENTS.DISPUTE_CREATED, {
    id: order.id,
    type: "order",
    amount: order.amount,
    currency: order.currency,
    customer: order.customer,
    disputeId: dispute.id,
    disputeReason: dispute.reason,
    disputeStatus: dispute.status,
    disputeStage: dispute.lifeCycleStage,
  });

  return dispute;
}
