/**
 * Payments v2 — the capture, the authorization, the refund, and the
 * eligibility question a checkout page asks before it renders.
 * https://developer.paypal.com/docs/api/payments/v2/
 *
 * Three parts: the money-moving actions on an authorization (capture, void)
 * and on a capture (refund, full or partial), the READ routes every one of
 * those objects links to with `self` — without them the emulator emitted
 * HATEOAS links that 404 — and `find-eligible-methods`, which moves no money
 * and stores nothing.
 */

import {
  getOrderById,
  setPaymentRefund,
  setPaymentStatus,
} from "@/lib/sync-store";
import { fireWebhook, type EmulatorResource } from "@/lib/emulator/events";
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
  capturesOf,
  payeeFor,
} from "@/lib/emulator/handlers/payment-objects";
import {
  capturedTotal,
  getAuthorizationLedger,
  recordAuthorizationCapture,
  recordAuthorizationRefund,
  voidAuthorizationRemainder,
  type AuthorizationCapture,
} from "@/lib/emulator/authorization-captures";
import {
  decimals,
  decimalsNotSupported,
  zeroExponentDecimals,
} from "@/lib/emulator/order-amount";
import {
  asObject,
  asString,
  buildRefund,
  captureIdFor,
  debugId,
  legacyRefusal,
  notFound,
  orderIdForAuthorization,
  orderIdForCapture,
  parseRefundId,
  refundIdFor,
  unprocessable,
  unprocessableAll,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import { invalid, validationFailure } from "@/lib/emulator/validate";
import { isRecord } from "@/lib/type-guards";
import { WEBHOOK_EVENTS, type Order } from "@/types";
import { nowIso } from "@/lib/now";
import { CURRENCY_CODE, roundMinorUnits } from "@/lib/money";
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
 * PayPal's default overage limit: "the sum of all captures to be up to 115%
 * of the order amount" (MAX_CAPTURE_AMOUNT_EXCEEDED, Payments v2's error
 * catalog). Measured 2026-10-09 (#848): on a 100.00 authorization a single
 * 115.00 capture and 40.00 then 75.00 both answered 201, and 115.01, or
 * 75.01 after 40.00, answered 422.
 */
const OVERAGE_LIMIT_PERCENT = 115;

/** The most an authorization's captures may sum to, in minor units. */
function overageLimitMinor(authorized: number): number {
  // Floored: a limit that rounds up would allow a cent more than 115%.
  return Math.floor(
    (Math.round(authorized * 100) * OVERAGE_LIMIT_PERCENT) / 100,
  );
}

/**
 * What a capture request asks for, or the 422 it earns. Measured 2026-10-09
 * (#848) on a USD 100.00 card authorization:
 *
 *   • no `amount` captures the full AUTHORIZED amount, not what is left of
 *     it: after a 40.00 capture, an empty body answered 422
 *     MAX_CAPTURE_AMOUNT_EXCEEDED (140.00 is over 115.00). PayPal's schema
 *     says the same: "If amount is not specified, the full authorized
 *     amount is captured."
 *   • "0.00" → 422 CANNOT_BE_ZERO_OR_NEGATIVE and "10.005" → 422
 *     DECIMAL_PRECISION, each with `field`, `value` and `location`;
 *   • EUR on the USD authorization → 422 AUTH_CAPTURE_CURRENCY_MISMATCH with
 *     no `field`, and the only refusal on this route whose link carries no
 *     `encType`;
 *   • a running total over 115% → 422 MAX_CAPTURE_AMOUNT_EXCEEDED, no
 *     `field`.
 *
 * On a JPY 1000 authorization (measured 2026-10-09, #968), JPY "10.5",
 * "10.000" and "0.001", and USD "10.000", → 422 DECIMALS_NOT_SUPPORTED,
 * winning over DECIMAL_PRECISION and over the currency mismatch.
 *
 * Which of the others wins when one request breaks two was not measured;
 * they are checked in the order sandbox checks the same rules on a refund
 * (handleRefundCapture below). `final_capture` defaults to false, and a
 * capture that brings the total to the authorized amount reads
 * `final_capture: true` and closes the authorization whatever was sent:
 * sandbox answered 40.00 then 75.00 (the second without the field), a lone
 * 115.00, a lone 100.00 sent with `final_capture: false`, and 40.00 then
 * 60.00 both sent with it false, each last capture with it true and the
 * authorization CAPTURED; a 10.00 or 15.00 capture after either of the
 * last two answered 422 AUTHORIZATION_ALREADY_CAPTURED (measured
 * 2026-10-09, #848, the second probe after review). So the 115% overage
 * is reachable only by a capture that crosses the authorized amount.
 */
function readCaptureRequest(
  body: Json,
  order: Order,
  alreadyCaptured: number,
): { amount: number; finalCapture: boolean } | { refusal: EmulatorResponse } {
  let amount = order.amount;
  const amountObj = asObject(body.amount);
  if (
    typeof amountObj.value === "string" ||
    typeof amountObj.value === "number"
  ) {
    // The value as text, as the refund reads it (handleRefundCapture).
    const sent = String(amountObj.value);
    amount = Number(sent);
    if (!Number.isFinite(amount) || amount <= 0) {
      return {
        refusal: unprocessable(
          "CANNOT_BE_ZERO_OR_NEGATIVE",
          "Must be greater than zero. If the currency supports decimals, only two decimal place precision is supported.",
          { field: "/amount/value", value: sent, location: "body" },
          "encType",
        ),
      };
    }
    // Orders v2's decimals rule, read in the amount's own currency, before
    // precision and the currency check: a fraction or three or more places
    // on HUF, JPY or TWD, or exactly three places ending in zero on a
    // non-zero whole part on any other currency. Measured credentialed on
    // 2026-10-09 (#968) on a JPY 1000 card authorization: JPY "10.5",
    // "10.000" and "0.001", and USD "10.000", each answered 422
    // DECIMALS_NOT_SUPPORTED with `field`, the `value` as sent, `location`
    // and Orders v2's description, full stop included. Orders v2's rule
    // rather than the refund's (`zeroExponentDecimals` alone, below): every
    // refusal measured on this route carries Orders v2's description word
    // for word where the refund's differ, and the trailing-zero half is
    // what answers USD "10.000" on the JPY authorization here, a row the
    // refund answered DECIMAL_PRECISION (#912). Inferred, not measured on
    // this route: the trailing-zero half on a USD authorization, and JPY
    // decimals on a USD authorization answering this rather than the
    // mismatch, as the refund measured that shape (#912).
    if (
      decimalsNotSupported({
        value: sent,
        currency_code: amountObj.currency_code,
      })
    ) {
      return {
        refusal: unprocessable(
          "DECIMALS_NOT_SUPPORTED",
          "Currency does not support decimals. Please refer to https://developer.paypal.com/docs/integration/direct/rest/currency-codes/ for more information.",
          { field: "/amount/value", value: sent, location: "body" },
          "encType",
        ),
      };
    }
    if (decimals({ value: sent }) > 2) {
      return {
        refusal: unprocessable(
          "DECIMAL_PRECISION",
          "If the currency supports decimals, only two decimal place precision is supported.",
          { field: "/amount/value", value: sent, location: "body" },
          "encType",
        ),
      };
    }
    // Case is not compared, as on the refund, where lower-case "usd" was
    // measured accepted; on this route it is inferred from that.
    const currency = amountObj.currency_code;
    if (
      typeof currency === "string" &&
      currency.toUpperCase() !== order.currency
    ) {
      return {
        refusal: unprocessable(
          "AUTH_CAPTURE_CURRENCY_MISMATCH",
          "Currency of capture must be the same as currency of authorization.",
          {},
          "none",
        ),
      };
    }
  }
  const total = roundMinorUnits(alreadyCaptured + amount);
  if (Math.round(total * 100) > overageLimitMinor(order.amount)) {
    return {
      refusal: unprocessable(
        "MAX_CAPTURE_AMOUNT_EXCEEDED",
        "Capture amount exceeds allowable limit. Please contact customer service or your account manager to request the change to your overage limit. The default overage limit is 115%, which allows the sum of all captures to be up to 115% of the order amount.",
        {},
        "encType",
      ),
    };
  }
  return {
    amount: roundMinorUnits(amount),
    finalCapture: body.final_capture === true || total >= order.amount - 0.001,
  };
}

/**
 * Write an authorization's captures onto its order's row, which is the
 * order's aggregate (lib/emulator/authorization-captures.ts): COMPLETED once
 * money moved, its refunded amount the sum across every capture, and
 * REFUNDED only once that sum is everything captured.
 */
export async function settleAuthorizationRow(orderId: string): Promise<void> {
  const ledger = getAuthorizationLedger(orderId);
  const captured = capturedTotal(ledger);
  const refunded = roundMinorUnits(
    (ledger?.captures ?? []).reduce(
      (sum, capture) => sum + capture.refundedAmount,
      0,
    ),
  );
  await setPaymentRefund(
    orderId,
    refunded,
    refunded <= 0
      ? "COMPLETED"
      : refunded >= captured - 0.001
        ? "REFUNDED"
        : "PARTIALLY_REFUNDED",
  );
}

/**
 * Capture a previously-created authorization — the money-moving half of the
 * AUTHORIZE flow. Returns a Capture object (not an order), like production.
 *
 * The amount sent is what moves (`readCaptureRequest`), and each capture is
 * its own resource with its own id, amount and webhook. One sent with
 * `final_capture` false, or without it, that leaves part of the authorized
 * amount uncaptured keeps the authorization open, PARTIALLY_CAPTURED, for the
 * next (#848).
 */
export async function handleCaptureAuthorization(
  authorizationId: string,
  body: Json,
): Promise<EmulatorResponse> {
  const order = await orderForAuthorization(authorizationId);
  // No AUTHORIZED order behind this id → the authorization doesn't exist.
  if (!order || order.status === "PENDING" || order.status === "APPROVED") {
    return notFound(`Authorization ${authorizationId} not found`, "none");
  }
  // Each 422 on this route carries its link with `encType`, as its 400 does
  // (`LinkDecoration` in lib/emulator/wire.ts): measured for #732 on
  // `AUTHORIZATION_VOIDED` and `AUTHORIZATION_ALREADY_CAPTURED`, and for
  // #848 on every amount refusal but the currency one;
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
  const authorizationStatus = authorizationStatusFor(order);
  if (authorizationStatus === "VOIDED") {
    return unprocessable(
      "AUTHORIZATION_VOIDED",
      `Authorization ${authorizationId} has been voided and can no longer be captured.`,
      {},
      "encType",
    );
  }
  // A final capture, or captures summing to the authorized amount, close it.
  // Measured 2026-10-09 (#848): a capture after either answered this.
  if (
    authorizationStatus !== "CREATED" &&
    authorizationStatus !== "PARTIALLY_CAPTURED"
  ) {
    return unprocessable(
      "AUTHORIZATION_ALREADY_CAPTURED",
      `Authorization ${authorizationId} has already been captured.`,
      {},
      "encType",
    );
  }

  const ledger = getAuthorizationLedger(order.id);
  const request = readCaptureRequest(body, order, capturedTotal(ledger));
  if ("refusal" in request) return request.refusal;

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

  const declined = scenario === "capture_denied";
  const capture: AuthorizationCapture = {
    id: captureIdFor(order.id, (ledger?.captures.length ?? 0) + 1),
    amount: request.amount,
    finalCapture: request.finalCapture,
    declined,
    refundedAmount: 0,
    createTime: nowIso(),
  };
  recordAuthorizationCapture(order.id, capture);
  // What the webhook says of this capture: its own id, amount and finality.
  const resource: EmulatorResource = {
    id: order.id,
    type: "order",
    amount: capture.amount,
    currency: order.currency,
    customer: order.customer,
    captureId: capture.id,
    finalCapture: capture.finalCapture,
  };

  if (declined) {
    await setPaymentStatus(order.id, "DECLINED");
    fireWebhook(WEBHOOK_EVENTS.CAPTURE_DENIED, resource);
    return {
      status: 201,
      body: await captureFor(order, "DECLINED", "authorization", capture),
    };
  }

  await settleAuthorizationRow(order.id);
  fireWebhook(WEBHOOK_EVENTS.CAPTURE_COMPLETED, resource);

  // Magic .79 applies to authorization captures too, and the dispute names
  // the capture that moved the money, for its amount: each capture of a
  // .79 authorization is disputed on its own.
  if (scenario === "dispute") {
    openDisputeForOrder(
      { ...order, status: "COMPLETED" },
      "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
      capture,
    ).catch(() => undefined);
  }

  return {
    status: 201,
    body: await captureFor(order, "COMPLETED", "authorization", capture),
  };
}

/**
 * Void an authorization: release the reserved funds. 204 No Content on
 * success, like production, and fires PAYMENT.AUTHORIZATION.VOIDED.
 *
 * A PARTIALLY_CAPTURED authorization voids too, releasing what its captures
 * left: measured 2026-10-09 (#848), a void after a 25.00 capture of 100.00
 * answered 204 and the authorization read VOIDED. The captures stand, so the
 * order's row keeps what they wrote.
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
  const authorizationStatus = authorizationStatusFor(order);
  if (authorizationStatus === "VOIDED") {
    return unprocessable(
      "AUTHORIZATION_VOIDED",
      `Authorization ${authorizationId} has already been voided.`,
      {},
      "none",
    );
  }
  if (
    authorizationStatus !== "CREATED" &&
    authorizationStatus !== "PARTIALLY_CAPTURED"
  ) {
    return unprocessable(
      "PREVIOUSLY_CAPTURED",
      `Authorization ${authorizationId} has been captured and can no longer be voided.`,
      {},
      "none",
    );
  }

  if (authorizationStatus === "PARTIALLY_CAPTURED") {
    voidAuthorizationRemainder(order.id);
  } else {
    await setPaymentStatus(order.id, "VOIDED");
  }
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
 *   • decimals the refund's currency does not take (HUF, JPY, TWD)
 *                            → 422 DECIMALS_NOT_SUPPORTED
 *   • more than two decimals → 422 DECIMAL_PRECISION
 *   • currency ≠ capture's  → 422 REFUND_CAPTURE_CURRENCY_MISMATCH
 *   • amount > remaining    → 422 REFUND_AMOUNT_EXCEEDED
 *   • already fully refunded → 422 CAPTURE_FULLY_REFUNDED
 *   • capture still settling (eCheck) → 422 CAPTURE_STATUS_NOT_COMPLETED
 *
 * Every 422 here links its `information_link` with neither `method` nor
 * `encType`, which is how sandbox answers this route (LinkDecoration in
 * lib/emulator/wire.ts; measured on every refusal but the eCheck one, which
 * follows the route).
 */
export async function handleRefundCapture(
  captureId: string,
  body: Json,
): Promise<EmulatorResponse> {
  // Captures are issued as CAP-<suffix> derived from ORD-<suffix> (CAP-X-2
  // and on for an authorization's later captures), so the id a real
  // integration passes (from the capture response or webhook) maps straight
  // back to the order. A bare ORDER id resolves to nothing, exactly as at
  // real PayPal — there is no capture under an order id, and accepting one
  // taught the most common Payments v2 mistake as valid.
  const orderId = orderIdForCapture(captureId);
  const order = orderId ? await getOrderById(orderId) : null;
  const capture = order
    ? capturesOf(order).find((candidate) => candidate.id === captureId)
    : undefined;
  if (!order || (!capture && captureId !== captureIdFor(order.id))) {
    // Real PayPal 404s an unknown capture id rather than faking success.
    return notFound(`Capture ${captureId} not found`, "none");
  }

  // This route's 422s carry their link with neither `method` nor `encType`
  // (`LinkDecoration` in lib/emulator/wire.ts): measured for #624 and #732
  // on `CAPTURE_FULLY_REFUNDED`, `CANNOT_BE_ZERO_OR_NEGATIVE` and
  // `REFUND_AMOUNT_EXCEEDED`, for #842 on `DECIMAL_PRECISION` and
  // `REFUND_CAPTURE_CURRENCY_MISMATCH`, and for #912 on
  // `DECIMALS_NOT_SUPPORTED`; `CAPTURE_STATUS_NOT_COMPLETED` takes the
  // route's decoration by inference.
  if (capture?.status === "REFUNDED") {
    return unprocessable(
      "CAPTURE_FULLY_REFUNDED",
      `Capture ${captureId} has already been fully refunded.`,
      {},
      "none",
    );
  }
  if (capture?.status === "PENDING") {
    return unprocessable(
      "CAPTURE_STATUS_NOT_COMPLETED",
      `Cannot initiate a refund as capture ${captureId} is pending settlement (eCheck). Settle it first, then refund.`,
      {},
      "none",
    );
  }
  if (!capture || capture.status === "DECLINED") {
    return notFound(
      `Capture ${captureId} not found: order ${order.id} is ${order.status}, so nothing was captured.`,
      "none",
    );
  }

  const alreadyRefunded = capture.refundedAmount;
  const remaining = roundMinorUnits(capture.amount - alreadyRefunded);

  // No amount in the body = refund the full remaining balance, like PayPal.
  let refundValue = remaining;
  const amountObj = asObject(body.amount);
  if (
    typeof amountObj.value === "string" ||
    typeof amountObj.value === "number"
  ) {
    // The value as text, spelled once: the spec gate reads a number in this
    // string field as its text (`declaredString` in
    // lib/emulator/openapi/schema.ts), so the rules below count and echo
    // that same text rather than relying on the gate having rewritten it.
    const sent = String(amountObj.value);
    refundValue = Number(sent);
    // Measured credentialed on 2026-10-08 (#842) on a USD 25.00 card
    // capture: "0.000" and "-0.001" each answered 422
    // CANNOT_BE_ZERO_OR_NEGATIVE, so the floor reads the value as sent and
    // wins over the precision rule below. Its `details[]` attribution is
    // #807's.
    if (!Number.isFinite(refundValue) || refundValue <= 0) {
      return unprocessable(
        "CANNOT_BE_ZERO_OR_NEGATIVE",
        "The refund amount must be greater than zero.",
        {},
        "none",
      );
    }
    // The currency's own decimals, read from the value as sent and the
    // refund amount's own `currency_code`, so it runs before the currency
    // check. Measured credentialed on 2026-10-09 (#912): on a JPY 1000 card
    // capture "10.5", "10.50", "0.5", "0.001", "10.005", "10.000" and
    // "5000.5" (over the remaining balance too), and on HUF and TWD 1000
    // captures "10.5" and "10.000", each answered 422 DECIMALS_NOT_SUPPORTED
    // with `field: "/amount/value"`, the `value` as sent, `location: "body"`
    // and this description, which unlike Orders v2's has no full stop.
    // JPY "10.5" on a USD capture answered it too, rather than the currency
    // mismatch; JPY "10.0" and "10.00" refunded 10. The floor above still
    // wins: JPY "0.000", "0.0" and "-0.5" answered CANNOT_BE_ZERO_OR_NEGATIVE.
    if (
      zeroExponentDecimals({
        value: sent,
        currency_code: amountObj.currency_code,
      })
    ) {
      return unprocessable(
        "DECIMALS_NOT_SUPPORTED",
        "Currency does not support decimals. Please refer to https://developer.paypal.com/docs/integration/direct/rest/currency-codes/ for more information",
        {
          field: "/amount/value",
          value: sent,
          location: "body",
        },
        "none",
      );
    }
    // Counted on the raw string, before anything rounds it: "0.001" used to
    // round to a 0.00 refund and "10.005" to 10.01, more than was asked.
    // Measured credentialed on 2026-10-08 (#842): "0.001", "10.005" and
    // "30.005" (over the remaining balance too) each answered 422
    // DECIMAL_PRECISION with exactly `field: "/amount/value"`, the `value`
    // as sent, `location: "body"`, this description, and one
    // `information_link` with neither `method` nor `encType`. It also wins
    // over the currency rule below: EUR "10.005" on the USD capture
    // answered DECIMAL_PRECISION. Orders v2's other DECIMALS_NOT_SUPPORTED
    // rule, three places ending in zero, does not hold here: USD "10.000",
    // "1.230", "10.050" and "1.000", and USD "10.000" on the JPY capture,
    // each answered DECIMAL_PRECISION (2026-10-09, #912).
    if (decimals({ value: sent }) > 2) {
      return unprocessable(
        "DECIMAL_PRECISION",
        "The value of the field should not be more than two decimal places.",
        {
          field: "/amount/value",
          value: sent,
          location: "body",
        },
        "none",
      );
    }
    // A refund moves the capture's own money, so it is in the capture's
    // currency. Measured credentialed on 2026-10-08 (#842): EUR "1.00" and
    // EUR "30.00" (over the remaining balance too) on the USD capture each
    // answered 422 REFUND_CAPTURE_CURRENCY_MISMATCH with this description
    // and no `field`, `value` or `location`; lower-case "usd" answered 201
    // and read back "USD", so case is not compared.
    const currency = amountObj.currency_code;
    if (
      typeof currency === "string" &&
      currency.toUpperCase() !== order.currency
    ) {
      return unprocessable(
        "REFUND_CAPTURE_CURRENCY_MISMATCH",
        "Refund must be in the same currency as the capture",
        {},
        "none",
      );
    }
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
  // An authorization's own capture keeps its refunds beside it and the row
  // sums them; any other capture IS the row.
  if (recordAuthorizationRefund(order.id, capture.id, newTotal)) {
    await settleAuthorizationRow(order.id);
  } else {
    await setPaymentRefund(
      order.id,
      newTotal,
      newTotal >= capture.amount - 0.001 ? "REFUNDED" : "PARTIALLY_REFUNDED",
    );
  }

  const refundId = refundIdFor(capture.id, alreadyRefunded, newTotal);
  const refundedAt = nowIso();

  fireWebhook(WEBHOOK_EVENTS.CAPTURE_REFUNDED, {
    id: order.id,
    type: "order",
    amount: order.amount,
    currency: order.currency,
    customer: order.customer,
    captureId: capture.id,
    refundAmount: refundValue,
    refundedTotal: newTotal,
    // The event's resource IS this refund — same id, same body.
    refundId,
  });

  return {
    status: 201,
    body: buildRefund({
      refundId,
      captureId: capture.id,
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
 * `self` link promises: any of an authorization's captures, each with its
 * own amount and status. A bare ORDER id 404s, like production.
 * https://developer.paypal.com/docs/api/payments/v2/#captures_get
 */
export async function handleGetCapture(
  captureId: string,
): Promise<EmulatorResponse> {
  const orderId = orderIdForCapture(captureId);
  const order = orderId ? await getOrderById(orderId) : null;
  const capture = order
    ? capturesOf(order).find((candidate) => candidate.id === captureId)
    : undefined;
  if (!order || !capture) {
    return notFound(`Capture ${captureId} not found`, "none");
  }
  return {
    status: 200,
    body: await captureFor(order, capture.status, "payments", capture),
  };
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
 * refund, so the refund id carries its capture and its own window (see
 * refundIdFor) and this answers from the capture: the refund exists exactly
 * when the capture's total reached that window's end. One consequence:
 * `create_time` reports the order's timestamp, because no per-refund time
 * is kept.
 * https://developer.paypal.com/docs/api/payments/v2/#refunds_get
 */
export async function handleGetRefund(
  refundId: string,
): Promise<EmulatorResponse> {
  const refund = parseRefundId(refundId);
  const orderId = refund ? orderIdForCapture(refund.captureId) : null;
  const order = orderId ? await getOrderById(orderId) : null;
  const capture = order
    ? capturesOf(order).find((candidate) => candidate.id === refund?.captureId)
    : undefined;
  // A window the capture never reached is a refund that never happened.
  if (
    !refund ||
    !order ||
    !capture ||
    capture.refundedAmount + 0.001 < refund.totalRefunded
  ) {
    return notFound(`Refund ${refundId} not found`, "none");
  }

  return {
    status: 200,
    body: buildRefund({
      refundId,
      captureId: capture.id,
      amount: refund.amount,
      currency: order.currency,
      totalRefunded: refund.totalRefunded,
      createTime: order.createdAt,
      // The merchant account the refund is paid from (RefundInput).
      payer: payeeFor(order),
    }),
  };
}

// ─── Find eligible methods ───────────────────────────────────────────────────
//
// `POST /v2/payments/find-eligible-methods` answers which payment methods a
// buyer may be offered. PayPal's v6 web SDK sample calls it from its server
// to hydrate the browser SDK (paypal-examples/v6-web-sdk-sample-integration,
// server/node/src/customApiEndpoints/findEligibleMethods.ts), and the answer
// says eligibility by PRESENCE: a method that is not eligible is absent from
// `eligible_methods`, not present with a false flag. Measured on sandbox
// (#619, 2026-10-01): an INCLUDE constraint of `["VENMO"]` answers
// `{"eligible_methods":{"venmo":{…}}}` and nothing else.
//
// Offline, PayPal is the only eligible method. Venmo, Pay Later, PayPal
// Credit, cards, Apple Pay and Google Pay all depend on a buyer, a device or
// a merchant configuration the emulator does not have, so they are absent
// and a page that hydrates from the answer offers the PayPal button alone.
//
// The gate in lib/emulator/openapi does not validate this operation (its
// note in scripts/vendor-openapi.mjs says why), so the refusals below are
// this handler's, each one measured on sandbox in #619 unless its comment
// says it follows from a measured one. Sandbox refuses in four layers, and
// so does this: the body's STRUCTURE first (400 INVALID_REQUEST, one detail),
// then its FIELD rules (400 VALIDATION_ERROR, every failing rule), then the
// business rules on the currency and the country (422), and last the
// payment-source constraint's ENUM values (400 INVALID_REQUEST). The order
// between the layers is measured too, on bodies that break two at once: a
// malformed `purchase_units` beside a three-letter country answers the
// structure, a lower-case currency beside a bad `value` answers the field
// rule, `C2` beside a lower-case currency answers the currency, and an
// unknown constraint type or payment source beside a three-letter country,
// a lower-case currency or `C2` answers the other refusal.
//
// `include_account_details: true` puts sandbox on another path (#706,
// measured 2026-10-01). Its structure layer, its currency refusal and its
// constraint-value refusal are the ones above, in the same order, but its
// field rules answer in the INVALID_REQUEST envelope under full dotted
// paths (`purchase_units[0].amount.value`), with `location` and, for every
// issue but a missing member, a description. It caps `payment_sources` at
// 100, measured (the path above keeps the document's 75, which sandbox
// does not enforce either: #758). It does not refuse `C2`. Its answer adds
// `eligible_in_paypal_network` and `recommended` to PayPal's entry and
// leaves `supplementary_data` out. A `false` flag answers as an absent one
// does, measured.

/** The payment sources `preferences.payment_source_constraint` may name. */
const PAYMENT_SOURCES: Record<string, true> = {
  PAYPAL: true,
  VENMO: true,
  PAYPAL_CREDIT: true,
  PAYPAL_PAY_LATER: true,
};

const PAYMENT_FLOWS: Record<string, true> = {
  ONE_TIME_PAYMENT: true,
  RECURRING_PAYMENT: true,
  VAULT_WITH_PAYMENT: true,
  VAULT_WITHOUT_PAYMENT: true,
};

/** PayPal's `country_code` pattern; `C2` is China's PayPal-only code. */
const COUNTRY_CODE = /^([A-Z]{2}|C2)$/;

/** PayPal's `money.value` pattern. It accepts `-5`, and so does sandbox. */
const MONEY_VALUE = /^((-?[0-9]+)|(-?([0-9]+)?[.][0-9]+))$/;

const PURCHASE_UNITS_MAX = 10;
const PAYMENT_SOURCES_MAX = 75;
/** Measured on the account-details path: 100 answered 200, 101 refused. */
const ACCOUNT_DETAILS_PAYMENT_SOURCES_MAX = 100;

/**
 * Sandbox's description for each field-rule issue on the account-details
 * path, measured. A missing member's detail carries no description.
 */
const ACCOUNT_DETAILS_DESCRIPTIONS: Partial<Record<EligibilityIssue, string>> =
  {
    INVALID_PARAMETER_SYNTAX:
      "The value of a field does not conform to the expected format.",
    INVALID_STRING_LENGTH:
      "The value of a field is either too short or too long.",
    INVALID_ARRAY_LENGTH:
      "The number of items in an array parameter is too small or too large.",
  };

/**
 * Sandbox's description for an enum value the payment-source constraint does
 * not know. Those two fields answer INVALID_PARAMETER_VALUE under
 * slash-separated paths, not MALFORMED_REQUEST_JSON under dotted ones.
 */
const INVALID_VALUE = "The value of a field is invalid.";

/**
 * The body as sandbox's deserializer binds it: a member whose value is
 * `null` is a member the body left out, at any depth. Measured in every
 * member this handler reads: `customer`, `purchase_units`, `amount`,
 * `preferences`, `payment_flow`, both flags and `payment_source_constraint`
 * answer 200 as absent ones do, `country_code` and `value` too, and a null
 * `currency_code`, `constraint_type` or `payment_sources` is the same
 * MISSING_REQUIRED_PARAMETER an absent one is. An array keeps its nulls,
 * because sandbox does not drop them: `payment_sources: [null]` is an
 * unknown source like `"BOGUS"`.
 */
function withoutNullMembers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNullMembers);
  if (!isRecord(value)) return value;
  const members: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(value)) {
    if (member !== null) members[key] = withoutNullMembers(member);
  }
  return members;
}

/**
 * The deserializer's refusal: a structure where a scalar belongs, a scalar
 * where a structure belongs, or a value outside an enum. Sandbox names the
 * field with dots (`preferences.payment_flow`) and reports only the first.
 */
function malformed(field: string): EmulatorResponse {
  return validationFailure(
    invalid(
      "MALFORMED_REQUEST_JSON",
      field,
      "The request JSON is not well formed.",
    ),
  );
}

/**
 * The first structural refusal the body earns, or null. Within an `amount`
 * the first member written is the one reported, which is how a streaming
 * deserializer meets them (measured: `{}` in both `currency_code` and
 * `value` reports whichever the body names first). Across the body's other
 * members the order below is the handler's: no measured body broke two of
 * them at once.
 */
function eligibilityStructureFailure(body: unknown): EmulatorResponse | null {
  // `[]`, `"x"` and `1` measured. The route preserves every parsed JSON type,
  // so all three reach this handler and PayPal's empty field is reproduced.
  if (!isRecord(body)) return malformed("");

  const { customer, purchase_units: units, preferences } = body;
  if (customer !== undefined && !isRecord(customer))
    return malformed("customer");
  // `{}` and `[]` measured: a structure where the code's text belongs.
  const country = isRecord(customer) ? customer.country_code : undefined;
  if (typeof country === "object") {
    return malformed("customer.country_code");
  }

  if (units !== undefined) {
    // `"x"` and `["x"]` both measured as `purchase_units`. Sandbox answers
    // `[null]` 500 INTERNAL_SERVICE_ERROR, and this refuses it like `["x"]`:
    // a recorded difference, since a 500 tells a client to retry a request
    // that can never succeed.
    if (!Array.isArray(units) || !units.every(isRecord)) {
      return malformed("purchase_units");
    }
    for (const { amount } of units) {
      if (amount === undefined) continue;
      if (!isRecord(amount)) return malformed("purchase_units.amount");
      // `{}` and `[]` measured in `value`, `{}` in `currency_code`, and in
      // the second unit as in the first: the field name carries no index.
      for (const [member, value] of Object.entries(amount)) {
        const scalar = member === "currency_code" || member === "value";
        if (scalar && typeof value === "object") {
          return malformed(`purchase_units.amount.${member}`);
        }
      }
    }
  }

  if (preferences === undefined) return null;
  if (!isRecord(preferences)) return malformed("preferences");
  if (
    preferences.payment_flow !== undefined &&
    !Object.hasOwn(PAYMENT_FLOWS, asString(preferences.payment_flow))
  ) {
    return malformed("preferences.payment_flow");
  }
  // `include_account_details: "yes"` measured; its sibling flag is the same
  // boolean in the same object.
  for (const flag of ["include_account_details", "include_vault_tokens"]) {
    const value = preferences[flag];
    if (value !== undefined && typeof value !== "boolean") {
      return malformed(`preferences.${flag}`);
    }
  }

  const constraint = preferences.payment_source_constraint;
  if (constraint === undefined) return null;
  // Not measured: an object where the deserializer met a scalar, which every
  // measured member of this body answers MALFORMED_REQUEST_JSON.
  if (!isRecord(constraint)) {
    return malformed("preferences.payment_source_constraint");
  }
  // Not measured: a scalar where the deserializer met an array, which every
  // measured member of this body answers MALFORMED_REQUEST_JSON.
  const sources = constraint.payment_sources;
  if (sources !== undefined && !Array.isArray(sources)) {
    return malformed("preferences.payment_source_constraint.payment_sources");
  }
  // Not measured: a structure where the deserializer met the text of
  // `constraint_type` or of a payment source, which every measured member of
  // this body answers MALFORMED_REQUEST_JSON (`country_code: {}`,
  // `value: []`, `currency_code: {}`). The constraint layer sees only text,
  // so an unknown name is still its INVALID_PARAMETER_VALUE, and so is a
  // null source, which is measured.
  if (typeof constraint.constraint_type === "object") {
    return malformed("preferences.payment_source_constraint.constraint_type");
  }
  if (
    sources?.some((source) => typeof source === "object" && source !== null)
  ) {
    return malformed("preferences.payment_source_constraint.payment_sources");
  }
  return null;
}

type EligibilityIssue =
  | "MISSING_REQUIRED_PARAMETER"
  | "INVALID_PARAMETER_SYNTAX"
  | "INVALID_STRING_LENGTH"
  | "INVALID_ARRAY_LENGTH";

/**
 * One failing field rule, named by the member's full dotted path
 * (`purchase_units[1].amount.value`). The account-details path answers it
 * under that path; the validator's path renames it (`validatorFieldName`).
 */
interface EligibilityDetail {
  path: string;
  issue: EligibilityIssue;
}

/**
 * A scalar member as the text sandbox's deserializer reads it, or undefined
 * when the body leaves it out (`null` included: see `withoutNullMembers`).
 * Measured on `country_code`, `currency_code` and `value`: a number or a
 * boolean is read as its text, so `12` meets the country pattern as "12"
 * and `true` meets the money pattern as "true". A structure never reaches
 * here, because the structure layer refuses it first.
 */
function scalarText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : String(value);
}

/**
 * Every field rule the (structurally sound) body breaks, in the handler's
 * order: sandbox's order between them changes from one request to the next
 * on both paths, measured by repeating one body. Only the payment-source
 * cap differs between the paths, so the caller names it.
 */
function eligibilityFieldViolations(
  body: Record<string, unknown>,
  paymentSourcesMax: number,
): EligibilityDetail[] {
  const details: EligibilityDetail[] = [];
  const customer = isRecord(body.customer) ? body.customer : {};
  const country = scalarText(customer.country_code);
  if (country !== undefined) {
    // `"USA"` and `true` answer both issues; `"us"` and `12` the syntax alone.
    if (country.length !== 2) {
      details.push({
        path: "customer.country_code",
        issue: "INVALID_STRING_LENGTH",
      });
    }
    if (!COUNTRY_CODE.test(country)) {
      details.push({
        path: "customer.country_code",
        issue: "INVALID_PARAMETER_SYNTAX",
      });
    }
  }

  const units = Array.isArray(body.purchase_units) ? body.purchase_units : [];
  // `[]` and eleven units both measured.
  if (
    Array.isArray(body.purchase_units) &&
    (units.length === 0 || units.length > PURCHASE_UNITS_MAX)
  ) {
    details.push({ path: "purchase_units", issue: "INVALID_ARRAY_LENGTH" });
  }
  units.forEach((unit, index) => {
    if (!isRecord(unit) || !isRecord(unit.amount)) return;
    const amount = `purchase_units[${index}].amount`;
    const currency = scalarText(unit.amount.currency_code);
    // `null` measured as missing; `"US"`, `12` and `true` as the length.
    if (currency === undefined) {
      details.push({
        path: `${amount}.currency_code`,
        issue: "MISSING_REQUIRED_PARAMETER",
      });
    } else if (currency.length !== 3) {
      details.push({
        path: `${amount}.currency_code`,
        issue: "INVALID_STRING_LENGTH",
      });
    }
    // An absent, null or empty value is answered 200, and so are `100` and
    // `1.5` as numbers, whose text the pattern accepts. `true` and `false`
    // are refused, as their text is not a number.
    const value = scalarText(unit.amount.value);
    if (value !== undefined && value !== "" && !MONEY_VALUE.test(value)) {
      details.push({
        path: `${amount}.value`,
        issue: "INVALID_PARAMETER_SYNTAX",
      });
    }
  });

  const preferences = isRecord(body.preferences) ? body.preferences : {};
  const constraint = preferences.payment_source_constraint;
  if (isRecord(constraint)) {
    const path = "preferences.payment_source_constraint";
    if (constraint.constraint_type === undefined) {
      details.push({
        path: `${path}.constraint_type`,
        issue: "MISSING_REQUIRED_PARAMETER",
      });
    }
    const sources = constraint.payment_sources;
    if (sources === undefined) {
      details.push({
        path: `${path}.payment_sources`,
        issue: "MISSING_REQUIRED_PARAMETER",
      });
    } else if (
      Array.isArray(sources) &&
      (sources.length === 0 || sources.length > paymentSourcesMax)
    ) {
      details.push({
        path: `${path}.payment_sources`,
        issue: "INVALID_ARRAY_LENGTH",
      });
    }
  }
  return details;
}

/**
 * The name sandbox's validator gives a member, which is not the document's:
 * `customer.country_code` whole, `eligibility_purchase_unit_requests` for
 * `purchase_units`, and the bare leaf (`currency_code`, `value`,
 * `payment_sources`) for every other member.
 */
function validatorFieldName(path: string): string {
  if (path === "customer.country_code") return path;
  if (path === "purchase_units") return "eligibility_purchase_unit_requests";
  return path.slice(path.lastIndexOf(".") + 1);
}

/**
 * The validator's refusal, in the envelope sandbox answers it with: no
 * `location` or `description` per detail, a sentence of its own for the
 * message, and `information_link` as a bare string. Two purchase units
 * missing a currency are one detail, as the field names carry no index.
 */
function eligibilityValidationError(
  violations: EligibilityDetail[],
): EmulatorResponse {
  const seen = new Set<string>();
  const details: { field: string; issue: EligibilityIssue }[] = [];
  for (const { path, issue } of violations) {
    const field = validatorFieldName(path);
    const key = `${field} ${issue}`;
    if (seen.has(key)) continue;
    seen.add(key);
    details.push({ field, issue });
  }
  return {
    status: 400,
    body: {
      name: "VALIDATION_ERROR",
      details,
      message: "Invalid request. See details.",
      information_link:
        "https://developer.paypal.com/docs/api/payments/#errors",
      debug_id: debugId(),
    },
  };
}

/**
 * The account-details path's refusal of the same rules: INVALID_REQUEST,
 * each detail under its full dotted path with `location`, its issue's
 * description when sandbox sends one, and the empty `links` sandbox sends
 * on every detail; no `links` beside them. Every unit is its own detail,
 * since the paths carry the index (two units missing a currency measured).
 */
function accountDetailsValidationError(
  violations: EligibilityDetail[],
): EmulatorResponse {
  return {
    status: 400,
    body: {
      name: "INVALID_REQUEST",
      message:
        "Request is not well-formed, syntactically incorrect, or violates schema.",
      details: violations.map(({ path, issue }) => {
        const description = ACCOUNT_DETAILS_DESCRIPTIONS[issue];
        return {
          field: path,
          location: "body",
          issue,
          ...(description === undefined ? {} : { description }),
          links: [],
        };
      }),
      debug_id: debugId(),
    },
  };
}

/**
 * `POST /v2/payments/find-eligible-methods`. `bodyPresent` is false for no
 * JSON body or an explicit `null`; unlike the other measured routes, sandbox
 * distinguishes both states from an explicit `{}` (#707).
 * https://developer.paypal.com/api/payments/v2/find-eligible-methods
 */
export function handleFindEligibleMethods(
  body: unknown,
  bodyPresent = true,
): EmulatorResponse {
  if (!bodyPresent || body === null) {
    return validationFailure(
      invalid("INVALID_PARAMETER_VALUE", "/", INVALID_VALUE),
    );
  }
  const bound = withoutNullMembers(body);
  const malformedBody = eligibilityStructureFailure(bound);
  if (malformedBody) return malformedBody;
  const request = isRecord(bound) ? bound : {};
  const preferences = isRecord(request.preferences) ? request.preferences : {};
  // The structure layer has made the flag a boolean or absent.
  const accountDetails = preferences.include_account_details === true;

  const violations = eligibilityFieldViolations(
    request,
    accountDetails ? ACCOUNT_DETAILS_PAYMENT_SOURCES_MAX : PAYMENT_SOURCES_MAX,
  );
  if (violations.length > 0) {
    return accountDetails
      ? accountDetailsValidationError(violations)
      : eligibilityValidationError(violations);
  }

  // A three-character code that is not three upper-case letters passes the
  // field rules and fails here, for the first unit that carries one:
  // `"usd"`, `"US1"` and `123` (read as "123") measured, as was the second
  // unit's index. A well-formed code PayPal does not support (`"XYZ"`) is
  // refused here too on sandbox, and not by this handler, which holds no
  // list of supported currencies (#703).
  const units = Array.isArray(request.purchase_units)
    ? request.purchase_units
    : [];
  const badCurrency = units.findIndex((unit) => {
    const amount = isRecord(unit) ? unit.amount : undefined;
    const code = isRecord(amount)
      ? scalarText(amount.currency_code)
      : undefined;
    return code !== undefined && !CURRENCY_CODE.test(code);
  });
  if (badCurrency !== -1) {
    return unprocessableAll([
      {
        field: `/purchase_units/${badCurrency}/amount/currency_code`,
        location: "body",
        issue: "INVALID_CURRENCY_CODE",
        description:
          "Currency code is invalid or is not currently supported. Please refer https://developer.paypal.com/docs/api/reference/currency-codes/ for list of supported currency codes.",
      },
    ]);
  }

  const customer = isRecord(request.customer) ? request.customer : {};
  const country = scalarText(customer.country_code);
  // `C2` passes the pattern and fails here, measured. The account-details
  // path answers it 200, and an unknown constraint value beside it with that
  // value's refusal, both measured.
  if (country === "C2" && !accountDetails) {
    return unprocessableAll([
      {
        field: "customer/country_code",
        location: "body",
        issue: "INVALID_COUNTRY_CODE",
        description:
          "Country code is invalid. Please refer to https://developer.paypal.com/docs/integration/direct/rest/country-codes/ for a list of supported country codes.",
      },
    ]);
  }

  const constraint = isRecord(preferences.payment_source_constraint)
    ? preferences.payment_source_constraint
    : null;
  const unknownValue = constraint && eligibilityConstraintFailure(constraint);
  if (unknownValue) return unknownValue;
  const named =
    constraint !== null &&
    Array.isArray(constraint.payment_sources) &&
    constraint.payment_sources.includes("PAYPAL");
  // INCLUDE without PAYPAL and EXCLUDE with it both leave nothing offline,
  // and an empty `eligible_methods` is what sandbox answers when nothing it
  // was allowed to consider is eligible.
  const paypalEligible =
    constraint === null ||
    (constraint.constraint_type === "INCLUDE" ? named : !named);

  if (accountDetails) {
    // Measured with and without `customer.country_code`, on an empty body,
    // and beside every constraint above: PayPal's entry gains the two flags
    // and the answer carries no `supplementary_data`. Sandbox answered both
    // flags false on every body measured, none of which named a buyer, and
    // the emulator has no buyer account for them to recognize.
    return {
      status: 200,
      body: {
        eligible_methods: paypalEligible
          ? {
              paypal: {
                can_be_vaulted: true,
                eligible_in_paypal_network: false,
                recommended: false,
              },
            }
          : {},
      },
    };
  }

  return {
    status: 200,
    body: {
      eligible_methods: paypalEligible
        ? { paypal: { can_be_vaulted: true } }
        : {},
      // Undocumented, and on every sandbox answer. Sandbox works the buyer's
      // country out from the request when the body does not name one; the
      // emulator has nothing to work it out from, so it echoes a named
      // country and otherwise leaves the field out rather than invent one.
      ...(country
        ? { supplementary_data: { buyer_country_code: country } }
        : {}),
    },
  };
}

/**
 * The constraint's enum values, refused after every other layer: an unknown
 * `constraint_type` or payment source beside a three-letter country answers
 * the field rule, beside `"usd"` the currency, and beside `C2` the country,
 * all measured. Sandbox names these two with slashes, not dots.
 */
function eligibilityConstraintFailure(
  constraint: Record<string, unknown>,
): EmulatorResponse | null {
  const { constraint_type: type, payment_sources: sources } = constraint;
  if (type !== "INCLUDE" && type !== "EXCLUDE") {
    return validationFailure(
      invalid(
        "INVALID_PARAMETER_VALUE",
        "preferences/constraint_type",
        INVALID_VALUE,
      ),
    );
  }
  const unknown = Array.isArray(sources)
    ? sources.findIndex(
        (source) => !Object.hasOwn(PAYMENT_SOURCES, asString(source)),
      )
    : -1;
  if (unknown === -1) return null;
  // Case matters: `"paypal"` is refused like `"BOGUS"`, and so is `null`.
  return validationFailure(
    invalid(
      "INVALID_PARAMETER_VALUE",
      `preferences/payment_sources/${unknown}`,
      INVALID_VALUE,
    ),
  );
}
