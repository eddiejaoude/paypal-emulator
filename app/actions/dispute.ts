"use server";

/**
 * Dispute Server Actions — open a simulated dispute against a captured
 * order, and resolve disputes the way real merchants can: accept the claim
 * (buyer wins, capture refunded) or settle via the sandbox-only adjudicate
 * endpoint. Offline-only: real disputes are created by buyers and managed in
 * PayPal's resolution centre.
 */

import {
  type ActionResult,
  fail,
  refreshDashboard,
  requireOffline,
} from "@/app/actions/result";
import { getOrderById } from "@/lib/sync-store";
import { getDisputeById, isDisputeReason } from "@/lib/dispute-store";
import {
  handleEmulatorRequest,
  openDisputeForOrder,
} from "@/lib/emulator/handlers";
import { WEBHOOK_EVENTS } from "@/types";

export type DisputeActionResult = ActionResult<{
  /**
   * The webhook this action fired. Resolutions also refund the capture when
   * the buyer wins, but only if that capture is still COMPLETED — a
   * condition this layer cannot see — so only the event that always fires is
   * reported, never a refund that may not have happened.
   */
  firedEvent?: string;
  /**
   * The payment the dispute is against. A resolution moves money on that
   * row — it refunds the capture in the buyer's favour — so the row is what
   * the developer wants to look at next, and the dispute knows which one it
   * is (`Dispute.orderId`).
   */
  href?: string;
  /** Link text for {@link DisputeActionResult.href}. */
  hrefLabel?: string;
}>;

/**
 * The disputed payment's own page, for the resolution toast. Resolved from
 * the stored dispute rather than passed in: the client only knows the
 * dispute id, and inventing a route from it would link to nothing.
 * `undefined` when the dispute (or its order) has gone — a toast with no
 * link still says what happened.
 */
async function disputedPaymentLink(
  disputeId: string,
): Promise<{ href: string; hrefLabel: string } | undefined> {
  const dispute = await getDisputeById(disputeId);
  if (!dispute) return undefined;
  return {
    href: `/dashboard/payments/${encodeURIComponent(dispute.orderId)}`,
    hrefLabel: "View payment",
  };
}

const OFFLINE_ONLY =
  "Disputes are simulated offline-only — real disputes are opened by buyers " +
  "and managed in PayPal's Resolution Center.";

/** Open a simulated dispute against a COMPLETED order. */
export async function simulateDispute(
  orderId: string,
  reason: string,
): Promise<DisputeActionResult> {
  const guard = await requireOffline(OFFLINE_ONLY);
  if (guard) return guard;
  if (!isDisputeReason(reason)) {
    return fail("Unknown dispute reason.");
  }

  const order = await getOrderById(orderId);
  if (!order) return fail(`Order ${orderId} not found`);
  if (order.status !== "COMPLETED") {
    return fail(
      `Only captured (COMPLETED) payments can be disputed — this order is ${order.status}.`,
    );
  }

  try {
    await openDisputeForOrder(order, reason);
    refreshDashboard();
    return { success: true };
  } catch (err) {
    return fail(err instanceof Error ? err.message : "Simulation failed");
  }
}

function emulatorError(body: unknown): string {
  const b = body as {
    message?: string;
    details?: Array<{ description?: string }>;
  } | null;
  return b?.details?.[0]?.description ?? b?.message ?? "Action failed";
}

/** Accept liability — resolves in the buyer's favour and refunds. */
export async function acceptClaim(
  disputeId: string,
): Promise<DisputeActionResult> {
  const guard = await requireOffline(OFFLINE_ONLY);
  if (guard) return guard;
  const res = await handleEmulatorRequest(
    "POST",
    ["v1", "customer", "disputes", disputeId, "accept-claim"],
    {},
  );
  if (res.status !== 200) {
    return fail(emulatorError(res.body));
  }
  refreshDashboard();
  return {
    success: true,
    firedEvent: WEBHOOK_EVENTS.DISPUTE_RESOLVED,
    ...(await disputedPaymentLink(disputeId)),
  };
}

/** Settle a dispute either way via the sandbox-only adjudicate endpoint. */
export async function adjudicateDispute(
  disputeId: string,
  outcome: "BUYER_FAVOR" | "SELLER_FAVOR",
): Promise<DisputeActionResult> {
  const guard = await requireOffline(OFFLINE_ONLY);
  if (guard) return guard;
  const res = await handleEmulatorRequest(
    "POST",
    ["v1", "customer", "disputes", disputeId, "adjudicate"],
    { adjudication_outcome: outcome },
  );
  // 200 with a link to the dispute, like accept-claim above: that is what
  // the Customer Disputes v1 reference documents for adjudicate, and what
  // the emulator now answers.
  if (res.status !== 200) {
    return fail(emulatorError(res.body));
  }
  refreshDashboard();
  return {
    success: true,
    firedEvent: WEBHOOK_EVENTS.DISPUTE_RESOLVED,
    ...(await disputedPaymentLink(disputeId)),
  };
}

/**
 * The merchant's responses to an open dispute, and the buyer's answer to an
 * offer — the same endpoints an integration calls, driven from the row.
 *
 * Each one reports the event its transition fires, because that delivery is
 * what the developer's handler has to cope with: CUSTOMER.DISPUTE.UPDATED
 * for a move, CUSTOMER.DISPUTE.RESOLVED when the dispute ends.
 */
async function disputeAction(
  disputeId: string,
  action: string,
  payload: Record<string, unknown>,
  firedEvent: string,
): Promise<DisputeActionResult> {
  const guard = await requireOffline(OFFLINE_ONLY);
  if (guard) return guard;
  const res = await handleEmulatorRequest(
    "POST",
    ["v1", "customer", "disputes", disputeId, action],
    payload,
  );
  if (res.status !== 200) return fail(emulatorError(res.body));
  refreshDashboard();
  return {
    success: true,
    firedEvent,
    ...(await disputedPaymentLink(disputeId)),
  };
}

/** Send the buyer a message — an inquiry's cheapest response. */
export async function sendDisputeMessage(
  disputeId: string,
  message: string,
): Promise<DisputeActionResult> {
  return disputeAction(
    disputeId,
    "send-message",
    { message },
    WEBHOOK_EVENTS.DISPUTE_UPDATED,
  );
}

/**
 * File evidence. The dashboard sends the structured evidence PayPal asks
 * for — a proof of fulfilment carries the carrier and tracking number — and
 * no documents: the API accepts uploads over multipart, and Studio records
 * a document's name and size only, never a file.
 */
export async function provideDisputeEvidence(
  disputeId: string,
  evidence: {
    evidenceType: string;
    notes?: string;
    carrier?: string;
    trackingNumber?: string;
  },
): Promise<DisputeActionResult> {
  const trackingNumber = evidence.trackingNumber?.trim();
  return disputeAction(
    disputeId,
    "provide-evidence",
    {
      evidences: [
        {
          evidence_type: evidence.evidenceType,
          ...(evidence.notes?.trim() ? { notes: evidence.notes.trim() } : {}),
          ...(trackingNumber
            ? {
                evidence_info: {
                  tracking_info: [
                    {
                      carrier_name: evidence.carrier?.trim() || "OTHER",
                      tracking_number: trackingNumber,
                    },
                  ],
                },
              }
            : {}),
        },
      ],
    },
    WEBHOOK_EVENTS.DISPUTE_UPDATED,
  );
}

/** Offer the buyer a refund to settle the inquiry. */
export async function makeDisputeOffer(
  disputeId: string,
  offer: { note: string; offerType: string; amount?: string },
): Promise<DisputeActionResult> {
  const amount = offer.amount?.trim();
  return disputeAction(
    disputeId,
    "make-offer",
    {
      note: offer.note,
      offer_type: offer.offerType,
      ...(amount
        ? { offer_amount: { currency_code: "USD", value: amount } }
        : {}),
    },
    WEBHOOK_EVENTS.DISPUTE_UPDATED,
  );
}

/**
 * Accept the outstanding offer as the buyer. Real buyers do this in PayPal's
 * Resolution Center with their own credentials; Studio has no buyer, so the
 * dashboard stands in for one — and PayPal refunds the offered amount, which
 * makes this a resolution rather than a move.
 */
export async function acceptDisputeOffer(
  disputeId: string,
): Promise<DisputeActionResult> {
  return disputeAction(
    disputeId,
    "accept-offer",
    { note: "Accepted by Studio's simulated buyer." },
    WEBHOOK_EVENTS.DISPUTE_RESOLVED,
  );
}

/** Escalate the inquiry to a PayPal claim. */
export async function escalateDispute(
  disputeId: string,
  note: string,
): Promise<DisputeActionResult> {
  return disputeAction(
    disputeId,
    "escalate",
    { note },
    WEBHOOK_EVENTS.DISPUTE_UPDATED,
  );
}
