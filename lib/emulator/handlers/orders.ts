/**
 * Orders v2 — create, read, capture and authorize.
 * https://developer.paypal.com/docs/api/orders/v2/
 *
 * The order is Studio's stored payment row: created PENDING, flipped
 * APPROVED by the buyer-approval leg, and moved by a capture (or an
 * authorize, for AUTHORIZE intent) — with the magic-amount failure scenarios
 * applied at the money-moving step, exactly where production fails.
 */

import {
  insertPayment,
  getOrderById,
  setPaymentStatus,
} from "@/lib/sync-store";
import { fireWebhook } from "@/lib/emulator/events";
import {
  failureScenarioFor,
  shouldFailOnce,
  sleep,
  SLOW_RESPONSE_MS,
} from "@/lib/emulator/failures";
import { rememberApprovalContext } from "@/lib/emulator/approval-context";
import { openDisputeForOrder } from "@/lib/emulator/handlers/open-dispute";
import {
  authorizationFor,
  authorizationStatusFor,
  captureFor,
  captureStatusFor,
} from "@/lib/emulator/handlers/payment-objects";
import {
  AMOUNT_VALUE,
  CURRENCY_CODE,
  matches,
  oneOf,
  required,
  requiredList,
  validate,
  type ValidationDetail,
} from "@/lib/emulator/validate";
import {
  asObject,
  buildOrder,
  captureIdFor,
  notFound,
  nowIso,
  randomId,
  rateLimited,
  serverError,
  unprocessable,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";
import type { Order } from "@/types";

/**
 * The amount rules PayPal applies to each purchase unit. A unit is addressed
 * by its reference_id in the error path, exactly as PayPal reports it —
 * `/purchase_units/@reference_id=='default'/amount/value`.
 */
function purchaseUnitDetails(raw: unknown): Array<ValidationDetail | null> {
  const unit = asObject(raw);
  const reference =
    typeof unit.reference_id === "string" && unit.reference_id.trim()
      ? unit.reference_id.trim()
      : "default";
  const at = `/purchase_units/@reference_id=='${reference}'`;

  if (unit.amount === undefined || unit.amount === null) {
    return [
      required(
        `${at}/amount`,
        unit.amount,
        "The total order amount is required on every purchase unit.",
      ),
    ];
  }

  const amount = asObject(unit.amount);
  return [
    required(
      `${at}/amount/value`,
      amount.value,
      "The order amount is required.",
    ),
    matches(
      `${at}/amount/value`,
      amount.value,
      AMOUNT_VALUE,
      'The value must be a numeric string with at most two decimal places, e.g. "25.00".',
    ),
    required(
      `${at}/amount/currency_code`,
      amount.currency_code,
      "The three-character ISO-4217 currency code is required.",
    ),
    matches(
      `${at}/amount/currency_code`,
      amount.currency_code,
      CURRENCY_CODE,
      'The currency code must be three upper-case letters, e.g. "USD".',
    ),
  ];
}

export async function handleCreateOrder(body: Json): Promise<EmulatorResponse> {
  // Real PayPal refuses an under-specified order. The emulator used to turn
  // `{}` into a $10.00 USD CAPTURE — which is exactly the request an
  // integration then ships to sandbox and watches 400.
  const units = Array.isArray(body.purchase_units) ? body.purchase_units : [];
  const invalid = validate([
    required(
      "/intent",
      body.intent,
      "The intent to either capture payment immediately or authorize a payment for an order after order creation.",
    ),
    oneOf(
      "/intent",
      body.intent,
      ["CAPTURE", "AUTHORIZE"],
      "The intent must be CAPTURE or AUTHORIZE.",
    ),
    requiredList(
      "/purchase_units",
      body.purchase_units,
      "An order must carry at least one purchase unit.",
    ),
    ...units.flatMap(purchaseUnitDetails),
  ]);
  if (invalid) return invalid;

  const intent = body.intent === "AUTHORIZE" ? "AUTHORIZE" : "CAPTURE";
  const amountObj = asObject(asObject(units[0]).amount);
  const value = String(amountObj.value);
  const currency = String(amountObj.currency_code);

  const id = `ORD-${randomId(6)}`;
  const order: Order = {
    kind: "order",
    id,
    status: "PENDING", // created, not yet captured
    amount: parseFloat(value) || 0,
    currency,
    customer: "buyer@personal.example.com",
    createdAt: nowIso(),
    intent,
  };
  await insertPayment(order);
  // Keep the return/cancel URLs so the approval page can send the "buyer"
  // back into the developer's app, like real PayPal.
  rememberApprovalContext(id, body.application_context);

  return {
    status: 201,
    body: buildOrder({
      id,
      status: "CREATED",
      intent,
      amount: order.amount,
      currency,
      createTime: order.createdAt,
      updateTime: order.createdAt,
    }),
  };
}

/**
 * The 201 a capture answers with: PayPal returns the ORDER, with the capture
 * inside its purchase unit and the order-level links reduced to `self`.
 * https://developer.paypal.com/docs/api/orders/v2/#orders_capture
 */
function capturedOrderResponse(
  order: Order,
  capture: Record<string, unknown>,
): EmulatorResponse {
  return {
    status: 201,
    body: buildOrder({
      id: order.id,
      status: "COMPLETED",
      currency: order.currency,
      payerEmail: order.customer,
      createTime: order.createdAt,
      updateTime: nowIso(),
      captures: [capture],
    }),
  };
}

export async function handleGetOrder(id: string): Promise<EmulatorResponse> {
  const order = await getOrderById(id);
  if (!order) return notFound(`Order ${id} not found`);

  // Refunds live on the capture in real PayPal — the order stays COMPLETED,
  // and an authorized order reads COMPLETED with the authorization attached.
  const wireStatus =
    order.status === "COMPLETED" ||
    order.status === "REFUNDED" ||
    order.status === "PARTIALLY_REFUNDED" ||
    order.status === "PENDING_SETTLEMENT" ||
    order.status === "AUTHORIZED"
      ? ("COMPLETED" as const)
      : order.status === "APPROVED"
        ? ("APPROVED" as const)
        : order.status === "VOIDED"
          ? ("VOIDED" as const)
          : ("CREATED" as const);

  // The documented "poll the order to find the capture" path: PayPal returns
  // the capture inside the order, so an integration that lost the capture
  // response can recover its id from here.
  const captureStatus = captureStatusFor(order);
  const authorizationStatus = authorizationStatusFor(order);

  return {
    status: 200,
    body: buildOrder({
      id: order.id,
      status: wireStatus,
      intent: order.intent,
      amount: order.amount,
      currency: order.currency,
      payerEmail: order.customer,
      createTime: order.createdAt,
      updateTime: nowIso(),
      ...(captureStatus
        ? { captures: [captureFor(order, captureStatus)] }
        : {}),
      ...(authorizationStatus
        ? { authorizations: [authorizationFor(order, authorizationStatus)] }
        : {}),
    }),
  };
}

export async function handleCaptureOrder(
  id: string,
): Promise<EmulatorResponse> {
  const order = await getOrderById(id);
  if (!order) return notFound(`Order ${id} not found`);

  // Intent gate — capturing an AUTHORIZE-intent order directly is a
  // different flow: authorize first, then capture the authorization.
  if (order.intent === "AUTHORIZE") {
    return unprocessable(
      "ACTION_DOES_NOT_MATCH_INTENT",
      `Order ${id} was created with intent AUTHORIZE. Call POST ` +
        `/v2/checkout/orders/${id}/authorize, then capture the returned ` +
        `authorization via POST /v2/payments/authorizations/{auth_id}/capture.`,
      { location: "body" },
    );
  }

  // Real PayPal refuses to capture an order the buyer hasn't approved, and a
  // create → capture flow with no approval step fails 100% of the time on
  // sandbox — so the emulator enforces the same rule rather than teaching it.
  if (order.status === "PENDING") {
    return unprocessable(
      "ORDER_NOT_APPROVED",
      `Order ${id} has not been approved by the buyer. Open the order's approve link (GET /approve?token=${id}) first — offline, visiting it approves instantly.`,
    );
  }
  if (order.status !== "APPROVED") {
    return unprocessable(
      "ORDER_ALREADY_CAPTURED",
      `Order ${id} cannot be captured — its status is ${order.status}.`,
    );
  }

  // ── Failure simulation (magic amounts — see lib/emulator/failures.ts) ────
  const scenario = failureScenarioFor(order.amount);

  if (scenario === "instrument_declined") {
    // Deterministic: this amount ALWAYS declines, like Stripe's decline card.
    // The recovery a real integration must implement is restarting the
    // approval flow so the buyer picks another funding source.
    return unprocessable(
      "INSTRUMENT_DECLINED",
      `The buyer's funding instrument declined the transaction. (Simulated: ` +
        `amounts ending .19 always decline.) Restart the approval flow — ` +
        `send the buyer back to approve with a different funding source — ` +
        `or create a new order with a different amount.`,
    );
  }
  if (scenario === "rate_limit" && shouldFailOnce(`capture-429:${order.id}`)) {
    return rateLimited();
  }
  if (
    scenario === "server_error" &&
    shouldFailOnce(`capture-500:${order.id}`)
  ) {
    return serverError();
  }
  if (scenario === "slow") {
    // Succeeds — eventually. Lets client timeout/abort handling be exercised.
    await sleep(SLOW_RESPONSE_MS);
  }

  // Deterministic (ORD-X → CAP-X) so the capture id returned here, the one in
  // the webhook payload, and the one accepted by the refund endpoint all agree.
  const captureId = captureIdFor(order.id);

  if (scenario === "capture_denied") {
    // The capture CALL is accepted but the payment is declined — the async
    // denial pattern: 201 with captures[0].status DECLINED, then the
    // PAYMENT.CAPTURE.DENIED webhook.
    await setPaymentStatus(id, "DECLINED");
    fireWebhook(WEBHOOK_EVENTS.CAPTURE_DENIED, {
      id: order.id,
      type: "order",
      amount: order.amount,
      currency: order.currency,
      customer: order.customer,
      captureId,
    });

    return capturedOrderResponse(order, captureFor(order, "DECLINED"));
  }

  if (scenario === "echeck") {
    // The call is ACCEPTED but the money hasn't moved: 201 with the capture
    // in status PENDING (reason ECHECK). Fulfilling here is the classic
    // eCheck bug — wait for PAYMENT.CAPTURE.COMPLETED (the row's Settle
    // button, standing in for days of bank settlement).
    await setPaymentStatus(id, "PENDING_SETTLEMENT");
    fireWebhook(WEBHOOK_EVENTS.CAPTURE_PENDING, {
      id: order.id,
      type: "order",
      amount: order.amount,
      currency: order.currency,
      customer: order.customer,
      captureId,
    });

    return capturedOrderResponse(order, captureFor(order, "PENDING"));
  }

  await setPaymentStatus(id, "COMPLETED");

  // Drive the developer's webhook handler, exactly like a real capture would.
  fireWebhook(WEBHOOK_EVENTS.CAPTURE_COMPLETED, {
    id: order.id,
    type: "order",
    amount: order.amount,
    currency: order.currency,
    customer: order.customer,
    captureId,
  });

  // Magic .79: the buyer disputes the fresh capture immediately.
  if (scenario === "dispute") {
    openDisputeForOrder(
      { ...order, status: "COMPLETED" },
      "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
    ).catch(() => undefined);
  }

  return capturedOrderResponse(order, captureFor(order, "COMPLETED"));
}

/**
 * Authorize an approved AUTHORIZE-intent order: reserve funds without moving
 * them. Mirrors handleCaptureOrder's guards and magic-amount scenarios, sets
 * the order AUTHORIZED, and fires PAYMENT.AUTHORIZATION.CREATED. The
 * authorization id is deterministic (ORD-X → AUTH-X) so the capture/void
 * endpoints, the webhook payload, and the wire response all agree.
 */
export async function handleAuthorizeOrder(
  id: string,
): Promise<EmulatorResponse> {
  const order = await getOrderById(id);
  if (!order) return notFound(`Order ${id} not found`);

  if (order.intent !== "AUTHORIZE") {
    return unprocessable(
      "ACTION_DOES_NOT_MATCH_INTENT",
      `Order ${id} was created with intent CAPTURE — call POST ` +
        `/v2/checkout/orders/${id}/capture instead.`,
      { location: "body" },
    );
  }
  if (order.status === "PENDING") {
    return unprocessable(
      "ORDER_NOT_APPROVED",
      `Order ${id} has not been approved by the buyer. Open the order's ` +
        `approve link (GET /approve?token=${id}) first — offline, visiting ` +
        `it approves instantly.`,
    );
  }
  if (order.status === "AUTHORIZED" || order.status === "VOIDED") {
    return unprocessable(
      "ORDER_ALREADY_AUTHORIZED",
      `Order ${id} has already been authorized (current status: ${order.status}).`,
    );
  }
  if (order.status !== "APPROVED") {
    return unprocessable(
      "ORDER_ALREADY_CAPTURED",
      `Order ${id} cannot be authorized — its status is ${order.status}.`,
    );
  }

  // Failure simulation applies at the money-reserving step for this intent.
  const scenario = failureScenarioFor(order.amount);
  if (scenario === "instrument_declined") {
    return unprocessable(
      "INSTRUMENT_DECLINED",
      `The buyer's funding instrument declined the authorization. ` +
        `(Simulated: amounts ending .19 always decline.) Restart the ` +
        `approval flow or create a new order with a different amount.`,
    );
  }
  if (scenario === "rate_limit" && shouldFailOnce(`auth-429:${order.id}`)) {
    return rateLimited();
  }
  if (scenario === "server_error" && shouldFailOnce(`auth-500:${order.id}`)) {
    return serverError();
  }
  if (scenario === "slow") await sleep(SLOW_RESPONSE_MS);

  await setPaymentStatus(id, "AUTHORIZED");

  fireWebhook(WEBHOOK_EVENTS.AUTHORIZATION_CREATED, {
    id: order.id,
    type: "order",
    amount: order.amount,
    currency: order.currency,
    customer: order.customer,
  });

  return {
    status: 201,
    body: buildOrder({
      id: order.id,
      status: "COMPLETED",
      currency: order.currency,
      payerEmail: order.customer,
      createTime: order.createdAt,
      updateTime: nowIso(),
      authorizations: [
        authorizationFor({ ...order, status: "AUTHORIZED" }, "CREATED"),
      ],
    }),
  };
}
