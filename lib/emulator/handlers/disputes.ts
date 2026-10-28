/**
 * Customer Disputes v1 — the read/act surface.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/
 *
 * Buyers create real disputes, so there is no create API to mirror (PayPal Emulator
 * opens simulated ones — see open-dispute.ts). What production does expose is
 * modelled here: list with its documented filters, get, and every action a
 * merchant answers a dispute with — message, evidence, offer, escalation,
 * accept-claim — plus the sandbox-only adjudicate endpoint and the buyer's
 * side of an offer, which PayPal Emulator simulates because there is no buyer here.
 *
 * The lifecycle is the point. A dispute starts as an INQUIRY awaiting the
 * merchant, and each action moves `status` (and therefore the derived
 * `dispute_state`) or the `dispute_life_cycle_stage`, exactly as PayPal's
 * own stage and status definitions describe:
 *
 *   INQUIRY / WAITING_FOR_SELLER_RESPONSE   ── send-message ───▶ WAITING_FOR_BUYER_RESPONSE
 *                                           ── make-offer ─────▶ WAITING_FOR_BUYER_RESPONSE
 *                                           ── provide-evidence▶ WAITING_FOR_BUYER_RESPONSE
 *                                           ── escalate ───────▶ CHARGEBACK / WAITING_FOR_SELLER_RESPONSE
 *   CHARGEBACK / WAITING_FOR_SELLER_RESPONSE── provide-evidence▶ UNDER_REVIEW
 *   any open state                          ── accept-claim ───▶ RESOLVED (buyer favour, refunded)
 *                                           ── accept-offer ───▶ RESOLVED (buyer favour, offer refunded)
 *                                           ── adjudicate ─────▶ RESOLVED (either way)
 *
 * Every one of those transitions fires CUSTOMER.DISPUTE.UPDATED carrying the
 * dispute as `GET /v1/customer/disputes/{id}` would answer it, so a handler
 * that branches on `dispute_life_cycle_stage` or `dispute_state` can be
 * built and proven offline.
 */

import {
  addDisputeActivity,
  getDisputeActivity,
  getDisputeById,
  getDisputes,
  updateDispute,
} from "@/lib/dispute-store";
import { getOrderById, setPaymentRefund } from "@/lib/sync-store";
import { fireWebhook } from "@/lib/emulator/events";
import { capturesOf } from "@/lib/emulator/handlers/payment-objects";
import { settleAuthorizationRow } from "@/lib/emulator/handlers/payments";
import { recordAuthorizationRefund } from "@/lib/emulator/authorization-captures";
import { getMockPublicUrl } from "@/lib/env";
import {
  AMOUNT_VALUE,
  moneyValue,
  oneOf,
  required,
  SHAPE_NAMED_ISSUES,
  validate,
} from "@/lib/emulator/validate";
import {
  asObject,
  buildDispute,
  buildDisputeEvidence,
  buildDisputeMessage,
  buildDisputeOffer,
  debugId,
  disputeStateFor,
  notFound,
  refundIdFor,
  selfLink,
  unprocessable,
  type DisputeOfferHistoryInput,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";
import type {
  Dispute,
  DisputeActivity,
  DisputeDocument,
  DisputeOfferEntry,
  DisputeOfferType,
  DisputeStage,
  DisputeStatus,
} from "@/types";
import { nowIso } from "@/lib/now";
import { roundMinorUnits } from "@/lib/money";

/**
 * PayPal's offer types. `REPLACEMENT_WITHOUT_REFUND` moves no money and is
 * documented as the one type that omits `offer_amount`.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#definition-offer_type
 */
const OFFER_TYPES: readonly DisputeOfferType[] = [
  "REFUND",
  "REFUND_WITH_RETURN",
  "REFUND_WITH_REPLACEMENT",
  "REPLACEMENT_WITHOUT_REFUND",
];

// ─── Projection: the stored dispute and its history as one wire object ───────

function offerFrom(
  dispute: Dispute,
  offers: DisputeOfferEntry[],
): { offer?: Record<string, unknown>; offerPending: boolean } {
  // `last` is the offer the projection reports on, so reading it here is the
  // same "any offers at all?" test the length check was — and it is what lets
  // the reads below stand without an assertion.
  const last = offers[offers.length - 1];
  if (!last) return { offerPending: false };

  const history: DisputeOfferHistoryInput[] = offers.map((entry) => ({
    offerTime: entry.at,
    actor: entry.actor,
    eventType: entry.eventType,
    offerType: entry.offerType,
    ...(entry.amount === undefined ? {} : { amount: entry.amount }),
    currency: entry.currency,
    ...(entry.note ? { notes: entry.note } : {}),
    lifeCycleStage: entry.stage,
  }));
  const proposals = offers.filter((entry) => entry.eventType === "PROPOSED");
  const latest = proposals[proposals.length - 1];

  return {
    offer: buildDisputeOffer({
      buyerRequestedAmount: dispute.amount,
      currency: dispute.currency,
      ...(latest?.amount === undefined
        ? {}
        : { sellerOfferedAmount: latest.amount }),
      offerType: latest?.offerType ?? last.offerType,
      history,
    }),
    // An offer is outstanding until the buyer answers it.
    offerPending: last.eventType === "PROPOSED",
  };
}

/**
 * The dispute exactly as every read and every event reports it: the stored
 * row plus its whole history. One projection, so the list, the detail, the
 * webhook resource and the dashboard can never disagree.
 */
async function disputeToWire(
  dispute: Dispute,
): Promise<Record<string, unknown>> {
  const activity = await getDisputeActivity(dispute.id);
  return disputeWireFrom(dispute, activity);
}

function disputeWireFrom(
  dispute: Dispute,
  activity: DisputeActivity[],
): Record<string, unknown> {
  const messages = activity
    .filter((entry) => entry.kind === "MESSAGE")
    .map((entry) =>
      buildDisputeMessage({
        postedBy: entry.actor,
        content: entry.content,
        timePosted: entry.at,
        documents: entry.documents,
      }),
    );
  const evidences = activity
    .filter((entry) => entry.kind === "EVIDENCE")
    .map((entry) =>
      buildDisputeEvidence({
        evidenceType: entry.evidenceType,
        source:
          entry.actor === "SELLER"
            ? "SUBMITTED_BY_SELLER"
            : "SUBMITTED_BY_BUYER",
        date: entry.at,
        lifeCycleStage: entry.stage,
        ...(entry.notes ? { notes: entry.notes } : {}),
        trackingInfo: entry.trackingInfo,
        refundIds: entry.refundIds,
        documents: entry.documents,
      }),
    );
  const { offer, offerPending } = offerFrom(
    dispute,
    activity.filter(
      (entry): entry is DisputeOfferEntry => entry.kind === "OFFER",
    ),
  );

  return buildDispute({
    id: dispute.id,
    transactionId: dispute.transactionId,
    reason: dispute.reason,
    status: dispute.status,
    lifeCycleStage: dispute.lifeCycleStage,
    ...(dispute.outcome ? { outcome: dispute.outcome } : {}),
    ...(dispute.outcome && dispute.refundedAmount !== undefined
      ? { refundedAmount: dispute.refundedAmount }
      : {}),
    amount: dispute.amount,
    currency: dispute.currency,
    customer: dispute.customer,
    createTime: dispute.createdAt,
    updateTime: dispute.updatedAt,
    messages,
    evidences,
    ...(offer ? { offer } : {}),
    offerPending,
  });
}

// ─── Transitions ─────────────────────────────────────────────────────────────

/**
 * Apply a transition and announce it.
 *
 * PayPal fires CUSTOMER.DISPUTE.UPDATED on every change to a dispute that is
 * not its creation or its resolution, and the event carries the dispute
 * itself — so the event is built from the SAME projection the REST read
 * answers with, after the write, never from the pre-transition row.
 */
async function transition(
  dispute: Dispute,
  changes: {
    status?: DisputeStatus;
    lifeCycleStage?: DisputeStage;
  },
): Promise<Dispute> {
  await updateDispute(dispute.id, changes);
  const updated = (await getDisputeById(dispute.id)) ?? {
    ...dispute,
    ...changes,
  };

  fireWebhook(WEBHOOK_EVENTS.DISPUTE_UPDATED, {
    id: dispute.orderId,
    type: "order",
    amount: dispute.amount,
    currency: dispute.currency,
    customer: dispute.customer,
    disputeId: dispute.id,
    disputeSnapshot: await disputeToWire(updated),
  });
  return updated;
}

/**
 * Refund the disputed capture, as PayPal does when the buyer wins: the
 * capture the dispute names (`transactionId`) records the refund and
 * PAYMENT.CAPTURE.REFUNDED fires with the refund as its resource. An
 * authorization's capture refunds through its ledger and the row sums the
 * captures (#848); any other capture IS the row. A dispute naming no
 * capture of the order falls back to the order's one capture, which is
 * what every dispute opened before #848 named. Returns what was actually
 * refunded, or null when there was nothing left to refund (an
 * already-refunded capture is not refunded twice, and the dispute still
 * resolves).
 */
async function refundDisputedCapture(
  dispute: Dispute,
  requested?: number,
): Promise<number | null> {
  const order = await getOrderById(dispute.orderId);
  if (!order) return null;
  const captures = capturesOf(order);
  const capture =
    captures.find((candidate) => candidate.id === dispute.transactionId) ??
    (captures.length === 1 ? captures[0] : undefined);
  if (
    !capture ||
    (capture.status !== "COMPLETED" && capture.status !== "PARTIALLY_REFUNDED")
  ) {
    return null;
  }

  const alreadyRefunded = capture.refundedAmount;
  const remaining = roundMinorUnits(capture.amount - alreadyRefunded);
  if (remaining <= 0) return null;

  const amount = Math.min(requested ?? remaining, remaining);
  const newTotal = roundMinorUnits(alreadyRefunded + amount);
  if (recordAuthorizationRefund(order.id, capture.id, newTotal)) {
    await settleAuthorizationRow(order.id);
  } else {
    await setPaymentRefund(
      order.id,
      newTotal,
      newTotal >= capture.amount - 0.001 ? "REFUNDED" : "PARTIALLY_REFUNDED",
    );
  }

  fireWebhook(WEBHOOK_EVENTS.CAPTURE_REFUNDED, {
    id: order.id,
    type: "order",
    amount: order.amount,
    currency: order.currency,
    customer: order.customer,
    captureId: capture.id,
    refundAmount: amount,
    refundedTotal: newTotal,
    refundId: refundIdFor(capture.id, alreadyRefunded, newTotal),
  });
  return amount;
}

/**
 * Resolve a dispute in the buyer's or seller's favour. Buyer favour refunds
 * the disputed capture (order → REFUNDED + PAYMENT.CAPTURE.REFUNDED), like
 * production. Fires CUSTOMER.DISPUTE.RESOLVED either way, with the amount
 * the resolution actually refunded in `dispute_outcome.amount_refunded`.
 *
 * `refund` says what money moves: `{}` refunds whatever the capture has
 * left (accept-claim, a buyer-favour adjudication), `{ amount }` refunds
 * exactly that much (an accepted offer), and `null` moves nothing at all —
 * a REPLACEMENT_WITHOUT_REFUND offer resolves in the buyer's favour while
 * refunding nothing, which is the whole point of that offer type.
 *
 * A resolution is terminal, and PayPal's CHARGEBACK stage is where a case
 * ends up once it has been decided rather than settled between the parties.
 */
async function resolveDispute(
  dispute: Dispute,
  outcome: "RESOLVED_BUYER_FAVOUR" | "RESOLVED_SELLER_FAVOUR",
  refund: { amount?: number } | null = {},
): Promise<void> {
  const refunded =
    outcome === "RESOLVED_BUYER_FAVOUR" && refund
      ? await refundDisputedCapture(dispute, refund.amount)
      : null;

  await updateDispute(dispute.id, {
    status: "RESOLVED",
    lifeCycleStage: "CHARGEBACK",
    outcome,
    ...(refunded === null ? {} : { refundedAmount: refunded }),
  });

  const resolved = (await getDisputeById(dispute.id)) ?? dispute;
  fireWebhook(WEBHOOK_EVENTS.DISPUTE_RESOLVED, {
    id: dispute.orderId,
    type: "order",
    amount: dispute.amount,
    currency: dispute.currency,
    customer: dispute.customer,
    disputeId: dispute.id,
    disputeSnapshot: await disputeToWire(resolved),
  });
}

// ─── List and read ───────────────────────────────────────────────────────────

/** PayPal's own default and ceiling for a dispute list page. */
const DISPUTE_PAGE_SIZE = 10;
const DISPUTE_PAGE_SIZE_MAX = 50;

/**
 * PayPal's `next_page_token` is opaque and base64 (its own pattern for the
 * parameter is `^[A-Za-z0-9+/=]+$`), and the caller is documented to take it
 * from the list response's links rather than to construct one. The
 * emulator's encodes the offset it resumes from — opaque to a caller, and
 * enough to page a stable, update-time-ordered list.
 */
function encodePageToken(offset: number): string {
  return Buffer.from(`offset:${offset}`, "utf8").toString("base64");
}

function decodePageToken(token: string | null): number {
  if (!token) return 0;
  const decoded = Buffer.from(token, "base64").toString("utf8");
  const offset = /^offset:(\d+)$/.exec(decoded);
  return offset ? Number(offset[1]) : 0;
}

/**
 * List disputes, honouring the documented filters rather than ignoring them:
 * an integration that pages or filters offline must get the same subset from
 * sandbox. `dispute_state` matches the state PayPal derives from the status
 * (see disputeStateFor), not the status itself, and accepts a comma-separated
 * list — PayPal's own parameter does.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#disputes_list
 */
export async function handleListDisputes(
  query: URLSearchParams,
): Promise<EmulatorResponse> {
  const states = (query.get("dispute_state") ?? "")
    .split(",")
    .map((state) => state.trim())
    .filter(Boolean);
  const transactionId = query.get("disputed_transaction_id");
  const after = Date.parse(query.get("update_time_after") ?? "");
  const before = Date.parse(query.get("update_time_before") ?? "");
  const requestedSize = Number(query.get("page_size"));
  const pageSize =
    Number.isFinite(requestedSize) && requestedSize > 0
      ? Math.min(Math.trunc(requestedSize), DISPUTE_PAGE_SIZE_MAX)
      : DISPUTE_PAGE_SIZE;
  const offset = decodePageToken(query.get("next_page_token"));

  const disputes = (await getDisputes()).filter((d) => {
    if (states.length && !states.includes(disputeStateFor(d.status))) {
      return false;
    }
    if (transactionId && d.transactionId !== transactionId) return false;
    const updated = Date.parse(d.updatedAt);
    if (Number.isFinite(after) && updated < after) return false;
    if (Number.isFinite(before) && updated > before) return false;
    return true;
  });

  const page = disputes.slice(offset, offset + pageSize);
  const nextOffset = offset + page.length;
  const base = `${getMockPublicUrl()}/v1/customer/disputes`;
  // The query a caller has to repeat to stay on the same filtered list.
  const filters = new URLSearchParams(query);
  filters.set("page_size", String(pageSize));

  const next = new URLSearchParams(filters);
  next.set("next_page_token", encodePageToken(nextOffset));

  return {
    status: 200,
    body: {
      items: await Promise.all(page.map(disputeToWire)),
      links: [
        selfLink(`${base}?${filters.toString()}`),
        // Only when there IS a next page: a `next` link to an empty page is
        // how a paging loop fails to terminate.
        ...(nextOffset < disputes.length
          ? [selfLink(`${base}?${next.toString()}`, "next", "GET")]
          : []),
      ],
    },
  };
}

export async function handleGetDispute(id: string): Promise<EmulatorResponse> {
  const dispute = await getDisputeById(id);
  if (!dispute) return notFound(`Dispute ${id} not found`);
  return { status: 200, body: await disputeToWire(dispute) };
}

// ─── Actions ─────────────────────────────────────────────────────────────────

/**
 * PayPal's `subsequent_action`: the one link that says what to do next.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#definition-subsequent_action
 */
function disputeAction(id: string): Record<string, unknown> {
  return {
    links: [selfLink(`${getMockPublicUrl()}/v1/customer/disputes/${id}`)],
  };
}

/** The dispute this action addresses, or the response that refuses it. */
async function openDispute(
  id: string,
): Promise<{ dispute: Dispute } | { refusal: EmulatorResponse }> {
  const dispute = await getDisputeById(id);
  if (!dispute) return { refusal: notFound(`Dispute ${id} not found`) };
  if (dispute.status === "RESOLVED") {
    return {
      refusal: unprocessable(
        "DISPUTE_ALREADY_RESOLVED",
        `Dispute ${id} has already been resolved.`,
      ),
    };
  }
  return { dispute };
}

/**
 * Messages and offers are inquiry-only: PayPal documents both as requiring
 * `dispute_life_cycle_stage: INQUIRY`, because in a claim each party talks
 * to PayPal instead of to the other side.
 */
function requireInquiry(
  dispute: Dispute,
  action: string,
): EmulatorResponse | null {
  return dispute.lifeCycleStage === "INQUIRY"
    ? null
    : unprocessable(
        "INVALID_DISPUTE_LIFECYCLE_STAGE",
        `Dispute ${dispute.id} is in the ${dispute.lifeCycleStage} stage; ` +
          `${action} is only available while the dispute is an INQUIRY.`,
      );
}

/**
 * Accept liability — resolves in the buyer's favour and refunds.
 *
 * 200 with a link back to the dispute, PayPal's `subsequent_action` shape:
 * the caller's next move is to re-read the dispute.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#disputes_accept-claim
 */
export async function handleAcceptClaim(id: string): Promise<EmulatorResponse> {
  const found = await openDispute(id);
  if ("refusal" in found) return found.refusal;
  await resolveDispute(found.dispute, "RESOLVED_BUYER_FAVOUR");
  return { status: 200, body: disputeAction(id) };
}

/**
 * Send a message to the other party — the merchant's cheapest response to an
 * inquiry. The buyer now owes an answer, so the dispute moves to
 * WAITING_FOR_BUYER_RESPONSE (dispute_state REQUIRED_OTHER_PARTY_ACTION).
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#disputes_send-message
 */
export async function handleSendDisputeMessage(
  id: string,
  body: Json,
  documents: DisputeDocument[] = [],
): Promise<EmulatorResponse> {
  const found = await openDispute(id);
  if ("refusal" in found) return found.refusal;
  const { dispute } = found;

  const invalid = validate([
    required("/message", body.message, "The message to the other party."),
  ]);
  if (invalid) return invalid;
  const stageRefusal = requireInquiry(dispute, "send-message");
  if (stageRefusal) return stageRefusal;

  await addDisputeActivity(dispute.id, {
    kind: "MESSAGE",
    actor: "SELLER",
    stage: dispute.lifeCycleStage,
    at: nowIso(),
    content: String(body.message),
    documents,
  });
  await transition(dispute, { status: "WAITING_FOR_BUYER_RESPONSE" });

  return { status: 200, body: disputeAction(id) };
}

/**
 * Provide evidence. PayPal accepts evidence from the merchant only while the
 * dispute is WAITING_FOR_SELLER_RESPONSE, and the answer depends on the
 * stage: in an INQUIRY the buyer must respond to what the merchant filed, in
 * a CHARGEBACK PayPal reviews it and decides — its own stage definition says
 * the case is PayPal's to determine and the other party waits for PayPal.
 *
 * The request is `multipart/form-data`: an `input` part carrying the JSON
 * (`{ "evidences": [...] }`) and one part per document. PayPal Emulator stores each
 * document's name and size and discards the bytes — see readMultipartBody in
 * app/api/mock/[...path]/route.ts.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#disputes_provide-evidence
 */
export async function handleProvideEvidence(
  id: string,
  body: Json,
  documents: DisputeDocument[] = [],
): Promise<EmulatorResponse> {
  const found = await openDispute(id);
  if ("refusal" in found) return found.refusal;
  const { dispute } = found;

  const evidences = Array.isArray(body.evidences) ? body.evidences : [];
  const invalid = validate([
    required(
      "/evidences",
      evidences.length ? "present" : undefined,
      "At least one evidence entry is required.",
    ),
    ...evidences.map((entry, index) =>
      required(
        `/evidences/${index}/evidence_type`,
        asObject(entry).evidence_type,
        "The evidence type, e.g. PROOF_OF_FULFILLMENT.",
      ),
    ),
  ]);
  if (invalid) return invalid;

  if (dispute.status !== "WAITING_FOR_SELLER_RESPONSE") {
    return unprocessable(
      "DISPUTE_STATE_NOT_ELIGIBLE_FOR_EVIDENCE",
      `Dispute ${id} is ${dispute.status}; evidence can only be provided ` +
        `while it is WAITING_FOR_SELLER_RESPONSE.`,
    );
  }

  const at = nowIso();
  for (const entry of evidences) {
    const evidence = asObject(entry);
    const info = asObject(evidence.evidence_info);
    await addDisputeActivity(dispute.id, {
      kind: "EVIDENCE",
      actor: "SELLER",
      stage: dispute.lifeCycleStage,
      at,
      evidenceType: String(evidence.evidence_type),
      ...(typeof evidence.notes === "string" ? { notes: evidence.notes } : {}),
      trackingInfo: trackingInfoFromWire(info.tracking_info),
      refundIds: refundIdsFromWire(info.refund_ids),
      documents,
    });
  }

  // An inquiry goes back to the buyer; a claim goes to PayPal to decide.
  await transition(dispute, {
    status:
      dispute.lifeCycleStage === "INQUIRY"
        ? "WAITING_FOR_BUYER_RESPONSE"
        : "UNDER_REVIEW",
  });

  return { status: 200, body: disputeAction(id) };
}

/** `evidence_info.tracking_info[]` as the store keeps it. */
function trackingInfoFromWire(
  value: unknown,
): Array<{ carrierName: string; trackingNumber: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const info = asObject(entry);
    const trackingNumber = info.tracking_number;
    if (typeof trackingNumber !== "string" || !trackingNumber) return [];
    return [
      {
        carrierName:
          typeof info.carrier_name === "string" ? info.carrier_name : "OTHER",
        trackingNumber,
      },
    ];
  });
}

/** `evidence_info.refund_ids[]`, which PayPal sends as `{refund_id}` objects. */
function refundIdsFromWire(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry === "string") return [entry];
    const refundId = asObject(entry).refund_id;
    return typeof refundId === "string" ? [refundId] : [];
  });
}

/**
 * Make an offer to settle the inquiry. `note` and `offer_type` are required
 * by PayPal; `offer_amount` is required for every type but
 * REPLACEMENT_WITHOUT_REFUND, which moves no money, and cannot exceed the
 * disputed amount. The buyer now owes an answer.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#disputes_make-offer
 */
export async function handleMakeOffer(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const found = await openDispute(id);
  if ("refusal" in found) return found.refusal;
  const { dispute } = found;

  const amount = asObject(body.offer_amount);
  const invalid = validate([
    required("/note", body.note, "The merchant's note about the offer."),
    required(
      "/offer_type",
      body.offer_type,
      "The offer type, e.g. REFUND or REFUND_WITH_RETURN.",
    ),
    oneOf(
      "/offer_type",
      body.offer_type,
      OFFER_TYPES,
      `The offer type must be one of ${OFFER_TYPES.join(", ")}.`,
    ),
    ...(body.offer_type === "REPLACEMENT_WITHOUT_REFUND"
      ? []
      : [
          moneyValue(
            "/offer_amount/value",
            amount.value,
            AMOUNT_VALUE,
            'The amount proposed to resolve the dispute, as a numeric string with at most two decimal places, e.g. "25.00".',
            SHAPE_NAMED_ISSUES,
          ),
        ]),
  ]);
  if (invalid) return invalid;

  const stageRefusal = requireInquiry(dispute, "make-offer");
  if (stageRefusal) return stageRefusal;

  const offerType = body.offer_type as DisputeOfferType;
  const offered =
    // REPLACEMENT_WITHOUT_REFUND is the one type that moves no money, and
    // PayPal documents it as the one that omits offer_amount.
    offerType === "REPLACEMENT_WITHOUT_REFUND"
      ? undefined
      : Number(amount.value);
  if (offered !== undefined && offered > dispute.amount + 0.001) {
    return unprocessable(
      "OFFER_AMOUNT_EXCEEDS_DISPUTE_AMOUNT",
      `The offer amount must not exceed the disputed amount of ` +
        `${dispute.amount.toFixed(2)} ${dispute.currency}.`,
      { field: "/offer_amount/value", location: "body" },
    );
  }

  const activity = await getDisputeActivity(dispute.id);
  const outstanding = activity.some(
    (entry) => entry.kind === "OFFER" && entry.eventType === "PROPOSED",
  );
  const answered = activity.some(
    (entry) =>
      entry.kind === "OFFER" &&
      (entry.eventType === "ACCEPTED" || entry.eventType === "DENIED"),
  );
  if (outstanding && !answered) {
    return unprocessable(
      "OFFER_ALREADY_MADE",
      `Dispute ${id} already has an offer awaiting the buyer's answer.`,
    );
  }

  await addDisputeActivity(dispute.id, {
    kind: "OFFER",
    actor: "SELLER",
    stage: dispute.lifeCycleStage,
    at: nowIso(),
    eventType: "PROPOSED",
    offerType,
    ...(offered === undefined ? {} : { amount: offered }),
    currency: dispute.currency,
    note: String(body.note),
  });
  await transition(dispute, { status: "WAITING_FOR_BUYER_RESPONSE" });

  return { status: 200, body: disputeAction(id) };
}

/**
 * The buyer accepts the merchant's offer. PayPal automatically refunds the
 * amount the merchant proposed and the dispute resolves in the buyer's
 * favour — so this is a real refund here too, for the OFFER's amount rather
 * than the whole capture.
 *
 * The caller is the buyer at real PayPal (a different token and scope);
 * PayPal Emulator has no buyer, so the endpoint stands in for one — which is exactly
 * what makes the offer path rehearsable offline.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#disputes_accept-offer
 */
export async function handleAcceptOffer(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const found = await openDispute(id);
  if ("refusal" in found) return found.refusal;
  const { dispute } = found;

  const activity = await getDisputeActivity(dispute.id);
  const offers = activity.filter(
    (entry): entry is DisputeOfferEntry => entry.kind === "OFFER",
  );
  const latest = offers[offers.length - 1];
  if (!latest || latest.eventType !== "PROPOSED") {
    return unprocessable(
      "NO_OFFER_TO_ACCEPT",
      `Dispute ${id} has no offer awaiting an answer.`,
    );
  }

  await addDisputeActivity(dispute.id, {
    kind: "OFFER",
    actor: "BUYER",
    stage: dispute.lifeCycleStage,
    at: nowIso(),
    eventType: "ACCEPTED",
    offerType: latest.offerType,
    ...(latest.amount === undefined ? {} : { amount: latest.amount }),
    currency: latest.currency,
    ...(typeof body.note === "string" && body.note ? { note: body.note } : {}),
  });

  // A replacement offer carries no amount, and refunds nothing.
  await resolveDispute(
    dispute,
    "RESOLVED_BUYER_FAVOUR",
    latest.amount === undefined ? null : { amount: latest.amount },
  );
  return { status: 200, body: disputeAction(id) };
}

/**
 * Escalate an inquiry to a PayPal claim: the stage becomes CHARGEBACK and,
 * per PayPal's own stage definition, PayPal shares the dispute with the
 * merchant, who must then accept the claim, submit evidence, or make an
 * offer — so the merchant owes the next move (WAITING_FOR_SELLER_RESPONSE).
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#disputes_escalate
 */
export async function handleEscalateDispute(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const found = await openDispute(id);
  if ("refusal" in found) return found.refusal;
  const { dispute } = found;

  const invalid = validate([
    required(
      "/note",
      body.note,
      "The note about the escalation of the dispute to a claim.",
    ),
  ]);
  if (invalid) return invalid;
  const stageRefusal = requireInquiry(dispute, "escalate");
  if (stageRefusal) return stageRefusal;

  await addDisputeActivity(dispute.id, {
    kind: "MESSAGE",
    actor: "SELLER",
    stage: "CHARGEBACK",
    at: nowIso(),
    content: String(body.note),
    documents: [],
  });
  await transition(dispute, {
    lifeCycleStage: "CHARGEBACK",
    status: "WAITING_FOR_SELLER_RESPONSE",
  });

  return { status: 200, body: disputeAction(id) };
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
  const found = await openDispute(id);
  if ("refusal" in found) return found.refusal;

  const outcome = body.adjudication_outcome;
  if (outcome !== "BUYER_FAVOR" && outcome !== "SELLER_FAVOR") {
    return {
      status: 400,
      body: {
        name: "VALIDATION_ERROR",
        message: "adjudication_outcome must be BUYER_FAVOR or SELLER_FAVOR.",
        debug_id: debugId(),
      },
    };
  }
  await resolveDispute(
    found.dispute,
    outcome === "BUYER_FAVOR"
      ? "RESOLVED_BUYER_FAVOUR"
      : "RESOLVED_SELLER_FAVOUR",
  );
  return { status: 200, body: disputeAction(id) };
}
