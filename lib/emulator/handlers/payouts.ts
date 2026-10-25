/**
 * Payouts v1 — batch create, batch read, item read, and cancelling an
 * unclaimed item.
 * https://developer.paypal.com/docs/api/payments.payouts-batch/v1/
 *
 * A payout is the one PayPal flow where the money leaves and the interesting
 * outcomes arrive LATER: a batch is accepted PENDING, moves to PROCESSING,
 * and only then does each item succeed, fail, get blocked, or sit UNCLAIMED
 * until the recipient opens a PayPal account. Marketplaces get that wrong in
 * production because sandbox makes it tedious to reach, so the emulator makes
 * every one of those states reachable: the batch advances from PayPal Emulator's
 * Payouts page (app/actions/payout.ts), and each item's outcome is selected by
 * its own magic amount, using the SAME cents table as the rest of the
 * emulator (lib/emulator/failures.ts) rather than a second convention:
 *
 *   .19  the batch is DENIED — refused outright, nothing processes
 *   .09  the item FAILED — accepted, then declined during processing
 *   .49  the item is UNCLAIMED — accepted, not landed; claimable or returned
 *   .79  the item is BLOCKED — PayPal itself intervened
 *
 * Anything else succeeds. The transient scenarios (.29 rate limit, .59 server
 * error, .99 slow) apply to the CREATE call, which is where an integration's
 * retry logic lives.
 */

import {
  getPayoutBatchBySenderBatchId,
  getPayoutBatchById,
  getPayoutItemById,
  insertPayoutBatch,
  updatePayoutItem,
} from "@/lib/payout-store";
import { fireWebhook } from "@/lib/emulator/events";
import {
  failureScenarioFor,
  scenarioFailure,
  shouldFailOnce,
  SLOW_RESPONSE_MS,
} from "@/lib/emulator/failures";
import { getMockPublicUrl } from "@/lib/env";
import {
  AMOUNT_VALUE,
  currencyCode,
  moneyValue,
  oneOf,
  required,
  requiredList,
  SHAPE_NAMED_ISSUES,
  validate,
  type ValidationDetail,
} from "@/lib/emulator/validate";
import {
  asObject,
  buildPayoutBatch,
  buildPayoutCreated,
  buildPayoutItem,
  debugId,
  informationLink,
  notFound,
  payoutBatchHeaderWireInput,
  payoutFee,
  payoutItemWireInput,
  randomId,
  selfLink,
  unprocessable,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";
import type { PayoutBatch, PayoutItem, PayoutItemStatus } from "@/types";
import { nowIso } from "@/lib/now";
import { roundMinorUnits } from "@/lib/money";
import { sleep } from "@/lib/sleep";

/** The recipient types PayPal accepts on a payout item. */
const RECIPIENT_TYPES = ["EMAIL", "PHONE", "PAYPAL_ID"] as const;

/**
 * Every status an item can REACH — PENDING is where it starts, so it is not
 * an outcome. Naming the set is what makes the tables below total.
 */
export type PayoutItemOutcome = Exclude<PayoutItemStatus, "PENDING">;

/**
 * The item outcome an amount selects, or null for the plain success path.
 * Exported because the batch time-travel (app/actions/payout.ts) resolves the
 * items and has to reach the same verdict this module documents.
 */
export function payoutItemOutcomeFor(amount: number): PayoutItemOutcome | null {
  switch (failureScenarioFor(amount)) {
    case "capture_denied":
      return "FAILED";
    case "echeck":
      return "UNCLAIMED";
    case "dispute":
      return "BLOCKED";
    default:
      return null;
  }
}

/**
 * True when this amount denies the WHOLE batch — PayPal's preliminary checks
 * refusing the request, which is a batch-level outcome and not an item one.
 */
export function deniesPayoutBatch(amount: number): boolean {
  return failureScenarioFor(amount) === "instrument_declined";
}

/** PayPal's own error name for each non-success item outcome. */
export const PAYOUT_ITEM_ERRORS: Record<string, string> = {
  FAILED: "RECEIVER_UNREGISTERED",
  BLOCKED: "RECEIVER_ACCOUNT_LOCKED",
  UNCLAIMED: "RECEIVER_UNREGISTERED",
};

/** The event each item outcome announces — one for every outcome there is. */
export const PAYOUT_ITEM_EVENTS: Record<PayoutItemOutcome, string> = {
  SUCCESS: WEBHOOK_EVENTS.PAYOUTS_ITEM_SUCCEEDED,
  FAILED: WEBHOOK_EVENTS.PAYOUTS_ITEM_FAILED,
  BLOCKED: WEBHOOK_EVENTS.PAYOUTS_ITEM_BLOCKED,
  UNCLAIMED: WEBHOOK_EVENTS.PAYOUTS_ITEM_UNCLAIMED,
  RETURNED: WEBHOOK_EVENTS.PAYOUTS_ITEM_CANCELED,
};

/**
 * A whole batch on the wire, items included. Exported because the Payouts
 * page's time-travel action answers with the batch it just advanced.
 */
export function batchToWire(batch: PayoutBatch): Record<string, unknown> {
  return buildPayoutBatch({
    ...payoutBatchHeaderWireInput(batch),
    items: batch.items.map(payoutItemWireInput),
  });
}

/** The `resource` a PAYMENT.PAYOUTSBATCH.* event carries. */
export function payoutBatchResource(batch: PayoutBatch) {
  return {
    id: batch.id,
    type: "payout-batch" as const,
    amount: batch.amount,
    currency: batch.currency,
    payoutBatch: batch,
  };
}

/** The `resource` a PAYMENT.PAYOUTS-ITEM.* event carries. */
export function payoutItemResource(item: PayoutItem) {
  return {
    id: item.id,
    type: "payout-item" as const,
    amount: item.amount,
    currency: item.currency,
    customer: item.receiver,
    payoutItem: item,
  };
}

// ─── Validation ──────────────────────────────────────────────────────────────

/**
 * The rules on one `items[]` entry. All of them are this handler's: the
 * Payouts v1 slice is vendored but not gated, so no schema runs before
 * dispatch on this family (see `handleCreatePayout`).
 *
 * Sandbox refuses each of these too, in its own vocabulary — a blank
 * receiver is `VALIDATION_ERROR` with `items[0].receiver` / "Receiver is
 * invalid or does not match with type", and a bogus `recipient_type` earns
 * the same envelope (PR #259, credentialed). What this emulator answers is
 * `INVALID_REQUEST` with `details[].issue` names, which the same run shows
 * is the wrong envelope for this family; correcting it renames every
 * refusal Payouts v1 makes and is tracked separately.
 *
 *   • `receiver` — `minLength: 0` and `pattern: ^.*$` in the document, so a
 *     blank receiver and a receiver of three spaces both satisfy it.
 *   • `amount.value` / `amount.currency` — `currency` types both as bare
 *     strings with no pattern and no length at all, so `usd`, `-5` and
 *     `12.345` all pass it. Sandbox refuses `usd`.
 *   • `recipient_type` — the document types it a string of at most 13
 *     characters and publishes NO enum for it here, so the three values
 *     PayPal names in prose are ours to check.
 */
function payoutItemDetails(
  raw: unknown,
  index: number,
): Array<ValidationDetail | null> {
  const item = asObject(raw);
  const at = `/items/${index}`;
  const amount = asObject(item.amount);
  return [
    required(
      `${at}/receiver`,
      item.receiver,
      "Every payout item needs a receiver: who the money goes to.",
    ),
    moneyValue(
      `${at}/amount/value`,
      amount.value,
      AMOUNT_VALUE,
      'The payout amount, as a numeric string with at most two decimal places, e.g. "25.00".',
      SHAPE_NAMED_ISSUES,
    ),
    currencyCode(
      `${at}/amount/currency`,
      amount.currency,
      'The three-character ISO-4217 currency code, e.g. "USD".',
      SHAPE_NAMED_ISSUES,
    ),
    oneOf(
      `${at}/recipient_type`,
      item.recipient_type,
      RECIPIENT_TYPES,
      `The recipient type must be one of ${RECIPIENT_TYPES.join(", ")}.`,
    ),
  ];
}

/**
 * PayPal's documented duplicate guard: a sender_batch_id used in the last 30
 * days is refused, and the refusal carries a link to the ORIGINAL payout so
 * the caller can reconcile instead of retrying.
 *
 * Built here rather than through `validate()` because that extra link is the
 * whole point of the response — an integration is meant to follow it.
 * https://developer.paypal.com/docs/api/payments.payouts-batch/v1/#definition-sender_batch_header
 */
function duplicateBatch(
  senderBatchId: string,
  original: PayoutBatch,
): EmulatorResponse {
  return {
    status: 400,
    body: {
      name: "INVALID_REQUEST",
      message:
        "Request is not well-formed, syntactically incorrect, or violates schema.",
      debug_id: debugId(),
      details: [
        {
          field: "/sender_batch_header/sender_batch_id",
          value: senderBatchId,
          location: "body",
          issue: "INVALID_PARAMETER_VALUE",
          description:
            `A payout with sender_batch_id ${senderBatchId} already exists ` +
            `(${original.id}). PayPal completes a payment only once for a ` +
            `sender_batch_id used within 30 days. Follow the link below ` +
            `rather than retrying.`,
        },
      ],
      links: [
        informationLink("INVALID_PARAMETER_VALUE"),
        selfLink(`${getMockPublicUrl()}/v1/payments/payouts/${original.id}`),
      ],
    },
  };
}

// ─── Endpoints ───────────────────────────────────────────────────────────────

/**
 * Create a payout batch. 201 with the batch HEADER and a link — PayPal does
 * not return the items here, and an integration that expected them offline
 * would break against sandbox.
 * https://developer.paypal.com/docs/api/payments.payouts-batch/v1/#payouts_post
 *
 * The batch lands PENDING ("your payout requests were received and will be
 * processed soon"), with a zero fee: PayPal populates the fee only once the
 * batch reaches PROCESSING. Advance it from PayPal Emulator's Payouts page.
 */
export async function handleCreatePayout(
  body: Json,
): Promise<EmulatorResponse> {
  const header = asObject(body.sender_batch_header);
  const items = Array.isArray(body.items) ? body.items : [];
  const invalid = validate([
    // Every rule on this endpoint is the handler's, because the Payouts v1
    // slice is vendored `gate: false` — sandbox answers a payout schema
    // violation `VALIDATION_ERROR`, not `INVALID_REQUEST`, so gating it
    // would put the wrong envelope name on a real API (the slice's own
    // comment in scripts/vendor-openapi.mjs quotes the run). An earlier
    // revision of #227 gated it and deleted the `/items` rule below on the
    // strength of the document's `minItems: 1`; both are reverted.
    required(
      "/sender_batch_header/sender_batch_id",
      header.sender_batch_id,
      "A sender_batch_id is required: it is what makes a payout request idempotent for 30 days.",
    ),
    requiredList(
      "/items",
      body.items,
      "A payout must carry at least one item.",
    ),
    ...items.flatMap(payoutItemDetails),
  ]);
  if (invalid) return invalid;

  const senderBatchId = String(header.sender_batch_id).trim();
  const existing = await getPayoutBatchBySenderBatchId(senderBatchId);
  if (existing) return duplicateBatch(senderBatchId, existing);

  const parsed = items.map((raw) => {
    const item = asObject(raw);
    const amount = asObject(item.amount);
    return {
      // payoutItemDetails refused anything but a finite money string through
      // moneyValue (lib/emulator/validate.ts), so this parse cannot miss.
      amount: Number(amount.value),
      currency: String(amount.currency),
      receiver: String(item.receiver),
      recipientType:
        typeof item.recipient_type === "string" &&
        (RECIPIENT_TYPES as readonly string[]).includes(item.recipient_type)
          ? (item.recipient_type as (typeof RECIPIENT_TYPES)[number])
          : typeof header.recipient_type === "string" &&
              (RECIPIENT_TYPES as readonly string[]).includes(
                header.recipient_type,
              )
            ? (header.recipient_type as (typeof RECIPIENT_TYPES)[number])
            : ("EMAIL" as const),
      senderItemId:
        typeof item.sender_item_id === "string" && item.sender_item_id.trim()
          ? item.sender_item_id.trim()
          : `ITEM-${randomId(6)}`,
      ...(typeof item.note === "string" && item.note.trim()
        ? { note: item.note.trim() }
        : {}),
    };
  });

  const total = roundMinorUnits(
    parsed.reduce((sum, item) => sum + item.amount, 0),
  );

  // The transient scenarios, on the call an integration retries. Keyed by the
  // sender's own batch id so a retry carrying the SAME id gets through — that
  // is the recovery loop these amounts exist to teach.
  const scenario = failureScenarioFor(total);
  if (
    scenario === "rate_limit" &&
    shouldFailOnce(`payout-429:${senderBatchId}`)
  ) {
    return scenarioFailure(scenario);
  }
  if (
    scenario === "server_error" &&
    shouldFailOnce(`payout-500:${senderBatchId}`)
  ) {
    return scenarioFailure(scenario);
  }
  if (scenario === "slow") await sleep(SLOW_RESPONSE_MS);

  const now = nowIso();
  const batchId = `PAYOUT-${randomId(10)}`;
  const batch: PayoutBatch = {
    id: batchId,
    status: "PENDING",
    senderBatchId,
    ...(typeof header.email_subject === "string" && header.email_subject.trim()
      ? { emailSubject: header.email_subject.trim() }
      : {}),
    amount: total,
    currency: parsed[0]?.currency ?? "USD",
    // Zero until the batch processes, exactly as PayPal documents.
    fees: 0,
    items: parsed.map((item, index) => ({
      id: `PAYOUTITEM-${randomId(6)}-${index + 1}`,
      batchId,
      status: "PENDING" as const,
      amount: item.amount,
      currency: item.currency,
      receiver: item.receiver,
      recipientType: item.recipientType,
      senderItemId: item.senderItemId,
      ...(item.note ? { note: item.note } : {}),
      createdAt: now,
      updatedAt: now,
    })),
    createdAt: now,
    updatedAt: now,
  };
  await insertPayoutBatch(batch);

  return {
    status: 201,
    body: buildPayoutCreated(payoutBatchHeaderWireInput(batch)),
  };
}

/**
 * Show a payout batch and its items.
 * https://developer.paypal.com/docs/api/payments.payouts-batch/v1/#payouts_get
 */
export async function handleGetPayout(id: string): Promise<EmulatorResponse> {
  const batch = await getPayoutBatchById(id);
  if (!batch) return notFound(`Payout batch ${id} not found`);
  return { status: 200, body: batchToWire(batch) };
}

/**
 * Show one payout item.
 * https://developer.paypal.com/docs/api/payments.payouts-batch/v1/#payouts-item_get
 */
export async function handleGetPayoutItem(
  id: string,
): Promise<EmulatorResponse> {
  const item = await getPayoutItemById(id);
  if (!item) return notFound(`Payout item ${id} not found`);
  return { status: 200, body: buildPayoutItem(payoutItemWireInput(item)) };
}

/**
 * Cancel an UNCLAIMED payout item — the money goes back to the sender.
 *
 * 200 with the item, whose transaction_status is RETURNED: PayPal states
 * outright that for this endpoint "the only possible transaction_status value
 * is RETURNED". The event it fires is PAYMENT.PAYOUTS-ITEM.CANCELED (one L —
 * PayPal's own spelling for this one).
 *
 * Only an UNCLAIMED item can be cancelled: a succeeded payout has already
 * landed in the recipient's account, and PayPal cannot claw it back here.
 * https://developer.paypal.com/docs/api/payments.payouts-batch/v1/#payouts-item_cancel
 */
export async function handleCancelPayoutItem(
  id: string,
): Promise<EmulatorResponse> {
  const item = await getPayoutItemById(id);
  if (!item) return notFound(`Payout item ${id} not found`);
  if (item.status !== "UNCLAIMED") {
    return unprocessable(
      "PAYOUT_ITEM_NOT_CANCELLABLE",
      `Payout item ${id} is ${item.status}; only an UNCLAIMED item can be cancelled.`,
    );
  }

  await updatePayoutItem(id, { status: "RETURNED" });
  const returned: PayoutItem = {
    ...item,
    status: "RETURNED",
    updatedAt: nowIso(),
  };
  fireWebhook(
    WEBHOOK_EVENTS.PAYOUTS_ITEM_CANCELED,
    payoutItemResource(returned),
  );

  return { status: 200, body: buildPayoutItem(payoutItemWireInput(returned)) };
}

/**
 * The payouts fee a batch is charged once it starts processing: the per-item
 * fee, summed. Exported for the time-travel action, which is what moves a
 * batch into PROCESSING and therefore what populates the fee.
 */
export function payoutBatchFee(batch: PayoutBatch): number {
  const total = batch.items.reduce(
    (sum, item) => sum + payoutFee(item.amount),
    0,
  );
  return roundMinorUnits(total);
}
