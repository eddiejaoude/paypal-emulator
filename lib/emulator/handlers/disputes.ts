/**
 * Customer Disputes v1 — the read/act surface.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/
 *
 * Buyers create real disputes, so there is no create API to mirror (Studio
 * opens simulated ones — see open-dispute.ts). What production does expose is
 * modelled here: list with its documented filters, get, accept-claim, and the
 * sandbox-only adjudicate endpoint for settling either way.
 */

import {
  getDisputeById,
  getDisputes,
  updateDispute,
} from "@/lib/dispute-store";
import { getOrderById, setPaymentStatus } from "@/lib/sync-store";
import { fireWebhook } from "@/lib/emulator/events";
import { getMockPublicUrl } from "@/lib/env";
import {
  buildDispute,
  captureIdFor,
  disputeStateFor,
  notFound,
  randomId,
  selfLink,
  unprocessable,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";
import type { Dispute } from "@/types";

function disputeToWire(d: Dispute): Record<string, unknown> {
  return buildDispute({
    id: d.id,
    transactionId: d.transactionId,
    reason: d.reason,
    status: d.status,
    lifeCycleStage: d.lifeCycleStage,
    ...(d.outcome ? { outcome: d.outcome } : {}),
    amount: d.amount,
    currency: d.currency,
    customer: d.customer,
    createTime: d.createdAt,
    updateTime: d.updatedAt,
  });
}

/**
 * Resolve a dispute in the buyer's or seller's favour. Buyer favour refunds
 * the disputed capture (order → REFUNDED + PAYMENT.CAPTURE.REFUNDED), like
 * production. Fires CUSTOMER.DISPUTE.RESOLVED either way.
 */
async function resolveDispute(
  dispute: Dispute,
  outcome: "RESOLVED_BUYER_FAVOUR" | "RESOLVED_SELLER_FAVOUR",
): Promise<void> {
  await updateDispute(dispute.id, {
    status: "RESOLVED",
    lifeCycleStage: "CHARGEBACK",
    outcome,
  });

  const order = await getOrderById(dispute.orderId);
  if (outcome === "RESOLVED_BUYER_FAVOUR" && order?.status === "COMPLETED") {
    await setPaymentStatus(order.id, "REFUNDED");
    fireWebhook(WEBHOOK_EVENTS.CAPTURE_REFUNDED, {
      id: order.id,
      type: "order",
      amount: order.amount,
      currency: order.currency,
      customer: order.customer,
      captureId: captureIdFor(order.id),
    });
  }

  fireWebhook(WEBHOOK_EVENTS.DISPUTE_RESOLVED, {
    id: dispute.orderId,
    type: "order",
    amount: dispute.amount,
    currency: dispute.currency,
    customer: dispute.customer,
    disputeId: dispute.id,
    disputeReason: dispute.reason,
    disputeStatus: "RESOLVED",
    disputeStage: "CHARGEBACK",
    disputeOutcome: outcome,
  });
}

/** PayPal's own default and ceiling for a dispute list page. */
const DISPUTE_PAGE_SIZE = 10;
const DISPUTE_PAGE_SIZE_MAX = 50;

/**
 * List disputes, honouring the documented filters rather than ignoring them:
 * an integration that pages or filters offline must get the same subset from
 * sandbox. `dispute_state` matches the state PayPal derives from the status
 * (see disputeStateFor), not the status itself.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#disputes_list
 */
export async function handleListDisputes(
  query: URLSearchParams,
): Promise<EmulatorResponse> {
  const state = query.get("dispute_state");
  const transactionId = query.get("disputed_transaction_id");
  const after = Date.parse(query.get("update_time_after") ?? "");
  const before = Date.parse(query.get("update_time_before") ?? "");
  const requestedSize = Number(query.get("page_size"));
  const pageSize =
    Number.isFinite(requestedSize) && requestedSize > 0
      ? Math.min(Math.trunc(requestedSize), DISPUTE_PAGE_SIZE_MAX)
      : DISPUTE_PAGE_SIZE;

  const disputes = (await getDisputes()).filter((d) => {
    if (state && disputeStateFor(d.status) !== state) return false;
    if (transactionId && d.transactionId !== transactionId) return false;
    const updated = Date.parse(d.updatedAt);
    if (Number.isFinite(after) && updated < after) return false;
    if (Number.isFinite(before) && updated > before) return false;
    return true;
  });

  return {
    status: 200,
    body: {
      items: disputes.slice(0, pageSize).map(disputeToWire),
      links: [selfLink(`${getMockPublicUrl()}/v1/customer/disputes`)],
    },
  };
}

export async function handleGetDispute(id: string): Promise<EmulatorResponse> {
  const dispute = await getDisputeById(id);
  if (!dispute) return notFound(`Dispute ${id} not found`);
  return { status: 200, body: disputeToWire(dispute) };
}

/**
 * Accept liability — resolves in the buyer's favour and refunds.
 *
 * 200 with a link back to the dispute, PayPal's `subsequent_action` shape:
 * the caller's next move is to re-read the dispute.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#disputes_accept-claim
 */
export async function handleAcceptClaim(id: string): Promise<EmulatorResponse> {
  const dispute = await getDisputeById(id);
  if (!dispute) return notFound(`Dispute ${id} not found`);
  if (dispute.status === "RESOLVED") {
    return unprocessable(
      "DISPUTE_ALREADY_RESOLVED",
      `Dispute ${id} has already been resolved.`,
    );
  }
  await resolveDispute(dispute, "RESOLVED_BUYER_FAVOUR");
  return { status: 200, body: disputeAction(id) };
}

/**
 * PayPal's `subsequent_action`: the one link that says what to do next.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#definition-subsequent_action
 */
function disputeAction(id: string): Record<string, unknown> {
  return {
    links: [selfLink(`${getMockPublicUrl()}/v1/customer/disputes/${id}`)],
  };
}

/**
 * Sandbox-only adjudicate endpoint — settle a dispute either way. 200 with
 * the dispute's link, like accept-claim; the emulator used to answer 204,
 * which left a caller following PayPal's documented response with nothing.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#disputes_adjudicate
 */
export async function handleAdjudicateDispute(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const dispute = await getDisputeById(id);
  if (!dispute) return notFound(`Dispute ${id} not found`);
  if (dispute.status === "RESOLVED") {
    return unprocessable(
      "DISPUTE_ALREADY_RESOLVED",
      `Dispute ${id} has already been resolved.`,
    );
  }
  const outcome = body.adjudication_outcome;
  if (outcome !== "BUYER_FAVOR" && outcome !== "SELLER_FAVOR") {
    return {
      status: 400,
      body: {
        name: "VALIDATION_ERROR",
        message: "adjudication_outcome must be BUYER_FAVOR or SELLER_FAVOR.",
        debug_id: `mock-${randomId(12)}`,
      },
    };
  }
  await resolveDispute(
    dispute,
    outcome === "BUYER_FAVOR"
      ? "RESOLVED_BUYER_FAVOUR"
      : "RESOLVED_SELLER_FAVOUR",
  );
  return { status: 200, body: disputeAction(id) };
}
