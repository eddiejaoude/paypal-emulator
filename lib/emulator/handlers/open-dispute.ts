/**
 * The simulated dispute a buyer opens against a captured order.
 *
 * A leaf, not part of the Customer Disputes v1 surface: real buyers open
 * disputes, so PayPal has no create API to mirror. PayPal Emulator opens them from
 * two places that must agree — the .79 magic amount inside a capture
 * (lib/emulator/handlers/orders.ts, payments.ts) and the Disputes page
 * (app/actions/dispute.ts) — which is why the writer lives here rather than
 * in either caller.
 */

import { insertDispute } from "@/lib/dispute-store";
import { emitWebhook } from "@/lib/emulator/events";
import { captureIdFor, randomId } from "@/lib/emulator/wire";
import { capturesOf } from "@/lib/emulator/handlers/payment-objects";
import { WEBHOOK_EVENTS } from "@/types";
import type { Dispute, DisputeReason, Order } from "@/types";
import { nowIso } from "@/lib/now";

/**
 * Open a simulated dispute against a captured order and fire the webhook.
 * `capture` names which of the order's captures is disputed, and for how
 * much (an authorization captured in parts, #848); left out, it is the one
 * capture of the order's whole amount.
 */
export async function openDisputeForOrder(
  order: Order,
  reason: DisputeReason,
  capture?: { id: string; amount: number },
): Promise<Dispute> {
  const now = nowIso();
  // Left out, the dispute names the order's first capture that moved money:
  // the one an authorization captured in parts took first (#848).
  const disputed =
    capture ??
    capturesOf(order).find((candidate) => candidate.status !== "DECLINED");
  const amount = disputed?.amount ?? order.amount;
  const dispute: Dispute = {
    id: `PP-D-${randomId(8)}`,
    transactionId: disputed?.id ?? captureIdFor(order.id),
    orderId: order.id,
    reason,
    status: "WAITING_FOR_SELLER_RESPONSE",
    lifeCycleStage: "INQUIRY",
    amount,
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
    amount,
    currency: order.currency,
    customer: order.customer,
    disputeId: dispute.id,
    captureId: dispute.transactionId,
    disputeReason: dispute.reason,
    disputeStatus: dispute.status,
    disputeStage: dispute.lifeCycleStage,
  });

  return dispute;
}
