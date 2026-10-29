"use server";

/**
 * Dispute Server Actions — open a simulated dispute against a captured
 * order, and resolve disputes the way real merchants can: accept the claim
 * (buyer wins, capture refunded) or settle via the sandbox-only adjudicate
 * endpoint. Offline-only: real disputes are created by buyers and managed in
 * PayPal's resolution centre. Offline-only gates the mode, not the caller, so
 * every action also goes through `assertLocalRequest` (#525).
 */

import {
  type ActionResult,
  assertLocalRequest,
  fail,
  failThrown,
  refreshDashboard,
  requireOffline,
  refuseInSnapshot,
} from "@/app/actions/result";
import { getOrderById } from "@/lib/sync-store";
import { getDisputeById, isDisputeReason } from "@/lib/dispute-store";
import {
  isEnumToken,
  isPayPalId,
  MAX_DISPUTE_TEXT,
  parseMoney,
  parseOptionalText,
  parseText,
} from "@/lib/action-input";
import { recordedEmulatorCall } from "@/lib/api-log-record";
import {
  handleEmulatorRequest,
  openDisputeForOrder,
} from "@/lib/emulator/handlers";
import type { EmulatorResponse } from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";
import { errorBodyMessage } from "@/lib/paypal-errors";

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

/** Names the surface in `assertLocalRequest`'s refusal. */
const SURFACE = "dispute action";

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
  "Disputes are simulated offline-only: real disputes are opened by buyers " +
  "and managed in PayPal's Resolution Center.";

const NOT_AN_ID =
  "That is not an id: ids are letters, digits, hyphens and underscores. " +
  "Use the row's own controls.";

/**
 * What the developer is told when a free-text field is empty or past
 * PayPal's 2000-character ceiling. One sentence for both, because both are
 * the same mistake from the form's point of view: the text as typed cannot
 * be sent.
 */
const TEXT_REFUSAL = `Enter between 1 and ${MAX_DISPUTE_TEXT} characters of text.`;

/**
 * A carrier name and a tracking number are labels rather than prose, and 64
 * characters is what PayPal's Shipment Tracking API allows a tracking
 * number — long enough for every real carrier reference.
 */
const MAX_LABEL = 64;

/**
 * Why an enum-shaped argument is checked for SHAPE here rather than against
 * a list: PayPal publishes ~20 evidence types and four offer types and adds
 * to them, the emulator already refuses a value outside the set it knows
 * (`oneOf` in lib/emulator/handlers/disputes.ts) and these actions surface
 * that refusal verbatim. What the shape check adds is the thing the set check
 * cannot: free text and structure-bearing characters never reach the body.
 */
const ENUM_REFUSAL = "That is not a PayPal enum value.";

/** Open a simulated dispute against a COMPLETED order. */
export async function simulateDispute(
  orderId: string,
  reason: string,
): Promise<DisputeActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Opening a dispute");
  if (frozen) return frozen;
  const guard = await requireOffline(OFFLINE_ONLY);
  if (guard) return guard;
  if (!isPayPalId(orderId)) return fail(NOT_AN_ID);
  if (!isDisputeReason(reason)) {
    return fail("Unknown dispute reason.");
  }

  const order = await getOrderById(orderId);
  if (!order) return fail(`Order ${orderId} not found`);
  if (order.status !== "COMPLETED") {
    return fail(
      `Only captured (COMPLETED) payments can be disputed. This order is ${order.status}.`,
    );
  }

  try {
    await openDisputeForOrder(order, reason);
    refreshDashboard();
    return { success: true };
  } catch (err) {
    return failThrown("open that dispute", err);
  }
}

/**
 * What the reader is told when the emulator answered and said no without
 * saying why: an error body carrying neither `details[0].description` nor
 * `message`, so there is nothing of PayPal's own for `errorBodyMessage` to
 * quote (#426). Worded as a refusal rather than as a throw because that is
 * what happened: the call was answered, and the answer said no.
 */
const EMULATOR_REFUSED =
  "The local emulator refused that dispute action and gave no reason. " +
  "Reload the page to see whether the dispute moved, then try again.";

/**
 * One Customer Disputes v1 action on the emulator, recorded as the POST it
 * stands in for (#1239): the handler is called in-process, so this is where
 * the write passes through. `payload` omitted is an action sent with no body
 * (accept-claim).
 */
function disputeCall(
  disputeId: string,
  action: string,
  payload?: Record<string, unknown>,
): Promise<EmulatorResponse> {
  return recordedEmulatorCall(
    {
      method: "POST",
      path: `/v1/customer/disputes/${encodeURIComponent(disputeId)}/${action}`,
      ...(payload === undefined ? {} : { body: payload }),
    },
    () =>
      handleEmulatorRequest(
        "POST",
        ["v1", "customer", "disputes", disputeId, action],
        payload ?? {},
      ),
  );
}

/** Accept liability — resolves in the buyer's favour and refunds. */
export async function acceptClaim(
  disputeId: string,
): Promise<DisputeActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Accepting a claim");
  if (frozen) return frozen;
  const guard = await requireOffline(OFFLINE_ONLY);
  if (guard) return guard;
  if (!isPayPalId(disputeId)) return fail(NOT_AN_ID);
  const res = await disputeCall(disputeId, "accept-claim");
  if (res.status !== 200) {
    return fail(errorBodyMessage(res.body, EMULATOR_REFUSED));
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
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Settling a dispute");
  if (frozen) return frozen;
  const guard = await requireOffline(OFFLINE_ONLY);
  if (guard) return guard;
  if (!isPayPalId(disputeId)) return fail(NOT_AN_ID);
  if (outcome !== "BUYER_FAVOR" && outcome !== "SELLER_FAVOR") {
    return fail(
      "The adjudication outcome must be BUYER_FAVOR or SELLER_FAVOR.",
    );
  }
  const res = await disputeCall(disputeId, "adjudicate", {
    adjudication_outcome: outcome,
  });
  // 200 with a link to the dispute, like accept-claim above: that is what
  // the Customer Disputes v1 reference documents for adjudicate, and what
  // the emulator now answers.
  if (res.status !== 200) {
    return fail(errorBodyMessage(res.body, EMULATOR_REFUSED));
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
  if (!isPayPalId(disputeId)) return fail(NOT_AN_ID);
  const res = await disputeCall(disputeId, action, payload);
  if (res.status !== 200)
    return fail(errorBodyMessage(res.body, EMULATOR_REFUSED));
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
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Sending a dispute message");
  if (frozen) return frozen;
  const text = parseText(message, MAX_DISPUTE_TEXT);
  if (text === null) return fail(TEXT_REFUSAL);
  return disputeAction(
    disputeId,
    "send-message",
    { message: text },
    WEBHOOK_EVENTS.DISPUTE_UPDATED,
  );
}

/**
 * File evidence. The dashboard sends the structured evidence PayPal asks
 * for — a proof of fulfilment carries the carrier and tracking number — and
 * no documents: the API accepts uploads over multipart, and PayPal Emulator records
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
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Providing dispute evidence");
  if (frozen) return frozen;
  if (!isEnumToken(evidence.evidenceType)) return fail(ENUM_REFUSAL);
  const notes = parseOptionalText(evidence.notes, MAX_DISPUTE_TEXT);
  if (notes === null) return fail(TEXT_REFUSAL);
  const carrier = parseOptionalText(evidence.carrier, MAX_LABEL);
  const trackingNumber = parseOptionalText(evidence.trackingNumber, MAX_LABEL);
  if (carrier === null || trackingNumber === null) {
    return fail(
      `A carrier name and a tracking number are at most ${MAX_LABEL} characters.`,
    );
  }
  return disputeAction(
    disputeId,
    "provide-evidence",
    {
      evidences: [
        {
          evidence_type: evidence.evidenceType,
          ...(notes ? { notes } : {}),
          ...(trackingNumber
            ? {
                evidence_info: {
                  tracking_info: [
                    {
                      carrier_name: carrier ?? "OTHER",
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
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Making a dispute offer");
  if (frozen) return frozen;
  const note = parseText(offer.note, MAX_DISPUTE_TEXT);
  if (note === null) return fail(TEXT_REFUSAL);
  if (!isEnumToken(offer.offerType)) return fail(ENUM_REFUSAL);
  // An empty amount field is the REPLACEMENT_WITHOUT_REFUND case (the one
  // offer type that moves no money), so absent stays absent; a typed one is
  // parsed, because this value is what PayPal would refund.
  const typed = typeof offer.amount === "string" ? offer.amount.trim() : "";
  const value = typed === "" ? undefined : parseMoney(typed);
  if (value === null) {
    return fail(
      "Enter an offer amount greater than zero with at most two decimal places.",
    );
  }
  return disputeAction(
    disputeId,
    "make-offer",
    {
      note,
      offer_type: offer.offerType,
      ...(value ? { offer_amount: { currency_code: "USD", value } } : {}),
    },
    WEBHOOK_EVENTS.DISPUTE_UPDATED,
  );
}

/**
 * Accept the outstanding offer as the buyer. Real buyers do this in PayPal's
 * Resolution Center with their own credentials; PayPal Emulator has no buyer, so the
 * dashboard stands in for one — and PayPal refunds the offered amount, which
 * makes this a resolution rather than a move.
 */
export async function acceptDisputeOffer(
  disputeId: string,
): Promise<DisputeActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Accepting a dispute offer");
  if (frozen) return frozen;
  return disputeAction(
    disputeId,
    "accept-offer",
    { note: "Accepted by PayPal Emulator's simulated buyer." },
    WEBHOOK_EVENTS.DISPUTE_RESOLVED,
  );
}

/** Escalate the inquiry to a PayPal claim. */
export async function escalateDispute(
  disputeId: string,
  note: string,
): Promise<DisputeActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Escalating a dispute");
  if (frozen) return frozen;
  const text = parseText(note, MAX_DISPUTE_TEXT);
  if (text === null) return fail(TEXT_REFUSAL);
  return disputeAction(
    disputeId,
    "escalate",
    { note: text },
    WEBHOOK_EVENTS.DISPUTE_UPDATED,
  );
}
