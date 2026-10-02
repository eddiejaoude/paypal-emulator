/**
 * Payments v2 — the capture, the authorization and the refund.
 * https://developer.paypal.com/docs/api/payments/v2/
 *
 * Two halves: the money-moving actions on an authorization (capture, void)
 * and on a capture (refund, full or partial), and the READ routes every one
 * of those objects links to with `self` — without them the emulator emitted
 * HATEOAS links that 404.
 */

import {
  getOrderById,
  setPaymentRefund,
  setPaymentStatus,
} from "@/lib/sync-store";
import { fireWebhook } from "@/lib/emulator/events";
import {
  failureScenarioFor,
  scenarioFailure,
  shouldFailOnce,
  SLOW_RESPONSE_MS,
} from "@/lib/emulator/failures";
import { openDisputeForOrder } from "@/lib/emulator/handlers/open-dispute";
import {
  authorizationDenied,
  authorizationFor,
  authorizationStatusFor,
  captureFor,
  captureStatusFor,
} from "@/lib/emulator/handlers/payment-objects";
import {
  asObject,
  buildRefund,
  captureIdFor,
  legacyRefusal,
  notFound,
  orderIdForAuthorization,
  orderIdForCapture,
  parseRefundId,
  refundIdFor,
  unprocessable,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";
import { nowIso } from "@/lib/now";
import { roundMinorUnits } from "@/lib/money";
import { sleep } from "@/lib/sleep";

/**
 * Resolve AUTH-X back to its order, or null.
 *
 * A bare ORDER id resolves to nothing: real PayPal has no authorization under
 * an order id and 404s the call, so an integration that reaches for
 * `/v2/payments/authorizations/{order_id}/capture` must fail here too.
 */
async function orderForAuthorization(authorizationId: string) {
  const orderId = orderIdForAuthorization(authorizationId);
  return orderId ? getOrderById(orderId) : null;
}

/**
 * Capture a previously-created authorization — the money-moving half of the
 * AUTHORIZE flow. Returns a Capture object (not an order), like production.
 */
export async function handleCaptureAuthorization(
  authorizationId: string,
): Promise<EmulatorResponse> {
  const order = await orderForAuthorization(authorizationId);
  // No AUTHORIZED order behind this id → the authorization doesn't exist.
  if (!order || order.status === "PENDING" || order.status === "APPROVED") {
    return notFound(`Authorization ${authorizationId} not found`, "none");
  }
  // Each 422 on this route carries its link with `encType`, as its 400 does
  // (`LinkDecoration` in lib/emulator/wire.ts): measured for #732 on
  // `AUTHORIZATION_VOIDED` and `AUTHORIZATION_ALREADY_CAPTURED`;
  // `AUTHORIZATION_DENIED` takes the route's decoration by inference.
  //
  // Measured 2026-10-02 (#691) on a card AUTHORIZE order whose card carried
  // `CCREJECT-REFUSED`: sandbox refuses to capture the DENIED authorization
  // with this 422.
  if (authorizationDenied(order)) {
    return unprocessable(
      "AUTHORIZATION_DENIED",
      `Authorization ${authorizationId} was denied by the card processor, so there is nothing to capture. Ask the buyer for another card and create a new order.`,
      {},
      "encType",
    );
  }
  if (order.status === "VOIDED") {
    return unprocessable(
      "AUTHORIZATION_VOIDED",
      `Authorization ${authorizationId} has been voided and can no longer be captured.`,
      {},
      "encType",
    );
  }
  if (order.status !== "AUTHORIZED") {
    return unprocessable(
      "AUTHORIZATION_ALREADY_CAPTURED",
      `Authorization ${authorizationId} has already been captured.`,
      {},
      "encType",
    );
  }

  const scenario = failureScenarioFor(order.amount);
  if (scenario === "rate_limit" && shouldFailOnce(`authcap-429:${order.id}`)) {
    return scenarioFailure(scenario);
  }
  if (
    scenario === "server_error" &&
    shouldFailOnce(`authcap-500:${order.id}`)
  ) {
    return scenarioFailure(scenario);
  }
  if (scenario === "slow") await sleep(SLOW_RESPONSE_MS);

  const captureId = captureIdFor(order.id);

  if (scenario === "capture_denied") {
    await setPaymentStatus(order.id, "DECLINED");
    fireWebhook(WEBHOOK_EVENTS.CAPTURE_DENIED, {
      id: order.id,
      type: "order",
      amount: order.amount,
      currency: order.currency,
      customer: order.customer,
      captureId,
    });
    return { status: 201, body: await captureFor(order, "DECLINED") };
  }

  await setPaymentStatus(order.id, "COMPLETED");
  fireWebhook(WEBHOOK_EVENTS.CAPTURE_COMPLETED, {
    id: order.id,
    type: "order",
    amount: order.amount,
    currency: order.currency,
    customer: order.customer,
    captureId,
  });

  // Magic .79 applies to authorization captures too.
  if (scenario === "dispute") {
    openDisputeForOrder(
      { ...order, status: "COMPLETED" },
      "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
    ).catch(() => undefined);
  }

  return { status: 201, body: await captureFor(order, "COMPLETED") };
}

/**
 * Void an authorization: release the reserved funds. 204 No Content on
 * success, like production, and fires PAYMENT.AUTHORIZATION.VOIDED.
 */
export async function handleVoidAuthorization(
  authorizationId: string,
): Promise<EmulatorResponse> {
  const order = await orderForAuthorization(authorizationId);
  if (!order || order.status === "PENDING" || order.status === "APPROVED") {
    return notFound(`Authorization ${authorizationId} not found`, "none");
  }
  // Measured 2026-10-02 (#691): sandbox answers a void of a DENIED
  // authorization `400 TRANSACTION_REFUSED` in the legacy envelope, the code
  // as `name` and no `details[].issue`. Sandbox's body carries no `details`
  // or `links` keys at all, where legacyRefusal sends both empty; a client
  // branching on `name` reads the two the same.
  if (authorizationDenied(order)) {
    return legacyRefusal(
      400,
      "TRANSACTION_REFUSED",
      `Authorization ${authorizationId} was denied by the card processor, so no funds are reserved and there is nothing to void.`,
    );
  }
  // This route's 422s carry their link with neither `method` nor `encType`
  // (`LinkDecoration` in lib/emulator/wire.ts, measured for #732). Sandbox
  // names the second void `PREVIOUSLY_VOIDED`; it is sent here as
  // `AUTHORIZATION_VOIDED` until #769.
  if (order.status === "VOIDED") {
    return unprocessable(
      "AUTHORIZATION_VOIDED",
      `Authorization ${authorizationId} has already been voided.`,
      {},
      "none",
    );
  }
  if (order.status !== "AUTHORIZED") {
    return unprocessable(
      "PREVIOUSLY_CAPTURED",
      `Authorization ${authorizationId} has been captured and can no longer be voided.`,
      {},
      "none",
    );
  }

  await setPaymentStatus(order.id, "VOIDED");
  fireWebhook(WEBHOOK_EVENTS.AUTHORIZATION_VOIDED, {
    id: order.id,
    type: "order",
    amount: order.amount,
    currency: order.currency,
    customer: order.customer,
  });

  return { status: 204, body: null };
}

/**
 * Refund a capture, fully or partially — real PayPal semantics:
 *   • no amount in the body → refund whatever remains
 *   • amount ≤ remaining    → partial refund; capture becomes
 *     PARTIALLY_REFUNDED until the running total reaches the capture
 *   • amount > remaining    → 422 REFUND_AMOUNT_EXCEEDED
 *   • already fully refunded → 422 CAPTURE_FULLY_REFUNDED
 *   • capture still settling (eCheck) → 422 CAPTURE_STATUS_NOT_COMPLETED
 */
export async function handleRefundCapture(
  captureId: string,
  body: Json,
): Promise<EmulatorResponse> {
  // Captures are issued as CAP-<suffix> derived from ORD-<suffix>, so the id a
  // real integration passes (from the capture response or webhook) maps
  // straight back to the order. A bare ORDER id resolves to nothing, exactly
  // as at real PayPal — there is no capture under an order id, and accepting
  // one taught the most common Payments v2 mistake as valid.
  const orderId = orderIdForCapture(captureId);
  const order = orderId ? await getOrderById(orderId) : null;
  if (!order) {
    // Real PayPal 404s an unknown capture id rather than faking success.
    return notFound(`Capture ${captureId} not found`, "none");
  }

  // This route's 422s carry their link with neither `method` nor `encType`
  // (`LinkDecoration` in lib/emulator/wire.ts): measured for #624 and #732
  // on `CAPTURE_FULLY_REFUNDED`, `CANNOT_BE_ZERO_OR_NEGATIVE` and
  // `REFUND_AMOUNT_EXCEEDED`; `CAPTURE_STATUS_NOT_COMPLETED` takes the
  // route's decoration by inference.
  if (order.status === "REFUNDED") {
    return unprocessable(
      "CAPTURE_FULLY_REFUNDED",
      `Capture ${captureId} has already been fully refunded.`,
      {},
      "none",
    );
  }
  if (order.status === "PENDING_SETTLEMENT") {
    return unprocessable(
      "CAPTURE_STATUS_NOT_COMPLETED",
      `Cannot initiate a refund as capture ${captureId} is pending settlement (eCheck). Settle it first, then refund.`,
      {},
      "none",
    );
  }
  if (order.status !== "COMPLETED" && order.status !== "PARTIALLY_REFUNDED") {
    return notFound(
      `Capture ${captureId} not found: order ${order.id} is ${order.status}, so nothing was captured.`,
      "none",
    );
  }

  const alreadyRefunded = order.refundedAmount ?? 0;
  const remaining = roundMinorUnits(order.amount - alreadyRefunded);

  // No amount in the body = refund the full remaining balance, like PayPal.
  let refundValue = remaining;
  const amountObj = asObject(body.amount);
  if (
    typeof amountObj.value === "string" ||
    typeof amountObj.value === "number"
  ) {
    refundValue = Number(amountObj.value);
    if (!Number.isFinite(refundValue) || refundValue <= 0) {
      return unprocessable(
        "CANNOT_BE_ZERO_OR_NEGATIVE",
        "The refund amount must be greater than zero.",
        {},
        "none",
      );
    }
    refundValue = roundMinorUnits(refundValue);
    if (refundValue > remaining + 0.001) {
      return unprocessable(
        "REFUND_AMOUNT_EXCEEDED",
        `The refund amount must be less than or equal to the capture amount that has not yet been refunded. Remaining: ${remaining.toFixed(2)} ${order.currency}.`,
        {},
        "none",
      );
    }
  }

  const newTotal = roundMinorUnits(alreadyRefunded + refundValue);
  const fullyRefunded = newTotal >= order.amount - 0.001;
  await setPaymentRefund(
    order.id,
    newTotal,
    fullyRefunded ? "REFUNDED" : "PARTIALLY_REFUNDED",
  );

  const refundId = refundIdFor(order.id, alreadyRefunded, newTotal);
  const refundedAt = nowIso();

  fireWebhook(WEBHOOK_EVENTS.CAPTURE_REFUNDED, {
    id: order.id,
    type: "order",
    amount: order.amount,
    currency: order.currency,
    customer: order.customer,
    captureId: captureIdFor(order.id),
    refundAmount: refundValue,
    refundedTotal: newTotal,
    // The event's resource IS this refund — same id, same body.
    refundId,
  });

  return {
    status: 201,
    body: buildRefund({
      refundId,
      captureId: captureIdFor(order.id),
      amount: refundValue,
      currency: order.currency,
      totalRefunded: newTotal,
      createTime: refundedAt,
    }),
  };
}

// ─── Payments v2 reads ───────────────────────────────────────────────────────
//
// The routes every capture, authorization and refund links to. Without them
// the emulator emitted `self` links that 404 — and an integration following
// PayPal's own HATEOAS could not be built offline at all.

/**
 * `GET /v2/payments/captures/{id}` — the capture on its own, as PayPal's
 * `self` link promises. A bare ORDER id 404s, like production.
 * https://developer.paypal.com/docs/api/payments/v2/#captures_get
 */
export async function handleGetCapture(
  captureId: string,
): Promise<EmulatorResponse> {
  const orderId = orderIdForCapture(captureId);
  const order = orderId ? await getOrderById(orderId) : null;
  const status = order ? captureStatusFor(order) : null;
  if (!order || !status) {
    return notFound(`Capture ${captureId} not found`, "none");
  }
  return { status: 200, body: await captureFor(order, status) };
}

/**
 * `GET /v2/payments/authorizations/{id}`.
 * https://developer.paypal.com/docs/api/payments/v2/#authorizations_get
 */
export async function handleGetAuthorization(
  authorizationId: string,
): Promise<EmulatorResponse> {
  const order = await orderForAuthorization(authorizationId);
  const status = order ? authorizationStatusFor(order) : null;
  if (!order || !status) {
    return notFound(`Authorization ${authorizationId} not found`, "none");
  }
  return { status: 200, body: authorizationFor(order, status) };
}

/**
 * `GET /v2/payments/refunds/{id}` — the refund a PAYMENT.CAPTURE.REFUNDED
 * resource links to with `self`.
 *
 * The emulator stores a running refunded TOTAL per capture, not a row per
 * refund, so the refund id carries its own window (see refundIdFor) and this
 * answers from the order: the refund exists exactly when the capture's total
 * reached that window's end. One consequence: `create_time` reports the
 * order's timestamp, because no per-refund time is kept.
 * https://developer.paypal.com/docs/api/payments/v2/#refunds_get
 */
export async function handleGetRefund(
  refundId: string,
): Promise<EmulatorResponse> {
  const refund = parseRefundId(refundId);
  const order = refund ? await getOrderById(refund.orderId) : null;
  if (!refund || !order)
    return notFound(`Refund ${refundId} not found`, "none");

  // A window the capture never reached is a refund that never happened.
  if ((order.refundedAmount ?? 0) + 0.001 < refund.totalRefunded) {
    return notFound(`Refund ${refundId} not found`, "none");
  }

  return {
    status: 200,
    body: buildRefund({
      refundId,
      captureId: captureIdFor(order.id),
      amount: refund.amount,
      currency: order.currency,
      totalRefunded: refund.totalRefunded,
      createTime: order.createdAt,
    }),
  };
}
