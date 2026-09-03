/**
 * PayPal API emulator — the request handlers behind /api/mock/*.
 *
 * These mirror the PayPal REST endpoints a server-side integration actually
 * calls (OAuth, Orders v2, Subscriptions, webhook verification) and are backed
 * by Studio's SQLite store, so state is real: a created order can be fetched,
 * captured, and refunded, and each transition is reflected in the dashboard.
 *
 * Capturing an order or creating a subscription also fires the matching webhook
 * to STUDIO_FORWARD_URL, so a developer's create → capture flow drives their
 * webhook handler end to end with no PayPal account and no internet.
 */

import {
  insertPayment,
  getOrderById,
  setPaymentStatus,
  setPaymentRefund,
  getSyncedPlans,
  setPlanPrice,
  setPlanDetails,
  setPlanStatus,
  getSubscribers,
  getSubscriberById,
  upsertSubscriber,
  updateSubscriberStatus,
  updateSubscriberPlan,
  setSubscriberTrialEnd,
  insertPlan,
  getSyncedProducts,
  getProductById,
  insertProduct,
  getSyncedWebhookEndpoints,
  insertWebhookEndpoint,
  removeWebhookEndpoint,
} from "@/lib/sync-store";
import {
  emitWebhook,
  resendWebhookDelivery,
  type EmulatorResource,
} from "@/lib/emulator/events";
import { getEvent } from "@/lib/webhook-store";
import { OFFLINE_PLAN_PREFIX } from "@/lib/catalog/ids";
import {
  failureScenarioFor,
  shouldFailOnce,
  sleep,
  SLOW_RESPONSE_MS,
} from "@/lib/emulator/failures";
import { verifyWebhookDelivery } from "@/lib/emulator/signature";
import { rememberApprovalContext } from "@/lib/emulator/approval-context";
import {
  rememberPendingRevise,
  getPendingRevise,
  clearPendingRevise,
} from "@/lib/emulator/revise-context";
import {
  insertDispute,
  getDisputes,
  getDisputeById,
  updateDispute,
} from "@/lib/dispute-store";
import type { Dispute, DisputeReason } from "@/types";
import { getMockPublicUrl } from "@/lib/env";
import { SUBSCRIPTION_ACTION_ALLOWED_FROM } from "@/lib/subscription-status";
import { WEBHOOK_EVENTS } from "@/types";
import type { BillingPlan, Order, Product, Subscriber } from "@/types";
import {
  authenticationFailure,
  basicCredentials,
  bearerToken,
  issueToken,
  oauthError,
  tokenIsValid,
  TOKEN_TTL_SECONDS,
} from "@/lib/emulator/auth";
import {
  AMOUNT_VALUE,
  CURRENCY_CODE,
  conforms,
  matches,
  oneOf,
  required,
  requiredList,
  validate,
  type ValidationDetail,
} from "@/lib/emulator/validate";
import {
  authorizationIdFor,
  buildAuthorization,
  buildBillingCycles,
  buildCapture,
  buildDispute,
  buildOrder,
  buildPlan,
  buildProduct,
  buildRefund,
  buildSubscription,
  buildWebhookEndpoint,
  captureIdFor,
  disputeStateFor,
  notFound,
  orderIdForAuthorization,
  orderIdForCapture,
  parseRefundId,
  randomId,
  rateLimited,
  refundIdFor,
  selfLink,
  serverError,
  unprocessable,
  type CaptureStatus,
  type EmulatorResponse,
} from "@/lib/emulator/wire";

// ─── Helpers ─────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

function asObject(value: unknown): Json {
  return value && typeof value === "object" ? (value as Json) : {};
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Fire a webhook for an emulator-side state change.
 *
 * Fire-and-forget, like real PayPal: the API response (capture, refund,
 * subscription create) returns immediately and the webhook arrives
 * asynchronously — so a slow handler never stalls the developer's API call,
 * and integrations can't accidentally depend on webhook-before-response
 * ordering that production won't give them. The event is recorded in
 * Studio's feed even when no STUDIO_FORWARD_URL is configured.
 */
function fireWebhook(eventType: string, resource: EmulatorResource): void {
  emitWebhook(eventType, resource).catch(() => undefined);
}

// ─── Auth ────────────────────────────────────────────────────────────────────

/**
 * The offline-only `expires_in` knob (see issueToken): a token that expires
 * on demand, so an integration's refresh-after-401 path can be driven. Not a
 * number, or absent → PayPal's own nine hours.
 */
function requestedTtlSeconds(raw: unknown): number {
  const seconds = Number(raw);
  if (raw === undefined || raw === null || raw === "") return TOKEN_TTL_SECONDS;
  if (!Number.isFinite(seconds)) return TOKEN_TTL_SECONDS;
  return Math.min(Math.max(Math.trunc(seconds), 0), TOKEN_TTL_SECONDS);
}

/**
 * `POST /v1/oauth2/token` — the exchange every PayPal SDK performs first.
 *
 * Offline there are no credentials to verify, so any non-empty pair passes.
 * What must be right is the SHAPE of the exchange — Basic header, grant type
 * — because that is what the integration has to get right against sandbox.
 */
function handleToken(body: Json, headers: Headers): EmulatorResponse {
  if (!basicCredentials(headers)) {
    return oauthError(
      401,
      "invalid_client",
      "Client Authentication failed. Send your client id and secret as an " +
        "Authorization: Basic <base64(client_id:secret)> header — offline, " +
        "any non-empty pair is accepted.",
    );
  }

  const grantType = typeof body.grant_type === "string" ? body.grant_type : "";
  if (!grantType) {
    return oauthError(400, "invalid_request", "Grant Type is NULL");
  }
  if (grantType !== "client_credentials") {
    return oauthError(
      400,
      "unsupported_grant_type",
      `Grant type ${grantType} is not supported — send ` +
        "grant_type=client_credentials.",
    );
  }

  const { accessToken, expiresIn } = issueToken(
    requestedTtlSeconds(body.expires_in),
  );
  return {
    status: 200,
    body: {
      scope: "https://uri.paypal.com/services/payments/payment",
      access_token: accessToken,
      token_type: "Bearer",
      app_id: "APP-STUDIO-OFFLINE",
      expires_in: expiresIn,
      nonce: nowIso(),
    },
  };
}

// ─── Orders v2 ─────────────────────────────────────────────────────────────────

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

async function handleCreateOrder(body: Json): Promise<EmulatorResponse> {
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
 * The status the capture of this order reads, or null when nothing was
 * captured yet.
 *
 * A refund never removes the capture — it moves the CAPTURE's status, which
 * is why a refunded order still reads COMPLETED on the wire with a REFUNDED
 * capture attached.
 * https://developer.paypal.com/docs/api/payments/v2/#definition-capture_status
 */
function captureStatusFor(order: Order): CaptureStatus | null {
  switch (order.status) {
    case "COMPLETED":
      return "COMPLETED";
    case "PARTIALLY_REFUNDED":
      return "PARTIALLY_REFUNDED";
    case "REFUNDED":
      return "REFUNDED";
    case "PENDING_SETTLEMENT":
      return "PENDING";
    case "DECLINED":
      return "DECLINED";
    default:
      return null;
  }
}

/** The order's capture, as every response that carries one shapes it. */
function captureFor(
  order: Order,
  status: CaptureStatus,
): Record<string, unknown> {
  return buildCapture({
    captureId: captureIdFor(order.id),
    orderId: order.id,
    status,
    amount: order.amount,
    currency: order.currency,
    // The emulator's only PENDING capture is the simulated eCheck.
    ...(status === "PENDING" ? { statusReason: "ECHECK" } : {}),
    createTime: order.createdAt,
    updateTime: nowIso(),
  });
}

/**
 * The status this order's authorization reads, or null when it has none.
 * Only an AUTHORIZE-intent order does: open while the order is AUTHORIZED,
 * VOIDED once released, CAPTURED after the authorization was captured.
 */
function authorizationStatusFor(
  order: Order,
): "CREATED" | "VOIDED" | "CAPTURED" | null {
  if (order.intent !== "AUTHORIZE") return null;
  switch (order.status) {
    case "AUTHORIZED":
      return "CREATED";
    case "VOIDED":
      return "VOIDED";
    case "COMPLETED":
    case "PARTIALLY_REFUNDED":
    case "REFUNDED":
      return "CAPTURED";
    default:
      return null;
  }
}

/** The order's authorization, as every response that carries one shapes it. */
function authorizationFor(
  order: Order,
  status: "CREATED" | "VOIDED" | "CAPTURED",
): Record<string, unknown> {
  return buildAuthorization({
    authorizationId: authorizationIdFor(order.id),
    orderId: order.id,
    status,
    amount: order.amount,
    currency: order.currency,
    createTime: order.createdAt,
    updateTime: nowIso(),
  });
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

async function handleGetOrder(id: string): Promise<EmulatorResponse> {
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

async function handleCaptureOrder(id: string): Promise<EmulatorResponse> {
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
async function handleAuthorizeOrder(id: string): Promise<EmulatorResponse> {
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
async function handleCaptureAuthorization(
  authorizationId: string,
): Promise<EmulatorResponse> {
  const order = await orderForAuthorization(authorizationId);
  // No AUTHORIZED order behind this id → the authorization doesn't exist.
  if (!order || order.status === "PENDING" || order.status === "APPROVED") {
    return notFound(`Authorization ${authorizationId} not found`);
  }
  if (order.status === "VOIDED") {
    return unprocessable(
      "AUTHORIZATION_VOIDED",
      `Authorization ${authorizationId} has been voided and can no longer be captured.`,
    );
  }
  if (order.status !== "AUTHORIZED") {
    return unprocessable(
      "AUTHORIZATION_ALREADY_CAPTURED",
      `Authorization ${authorizationId} has already been captured.`,
    );
  }

  const scenario = failureScenarioFor(order.amount);
  if (scenario === "rate_limit" && shouldFailOnce(`authcap-429:${order.id}`)) {
    return rateLimited();
  }
  if (
    scenario === "server_error" &&
    shouldFailOnce(`authcap-500:${order.id}`)
  ) {
    return serverError();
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
    return { status: 201, body: captureFor(order, "DECLINED") };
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

  return { status: 201, body: captureFor(order, "COMPLETED") };
}

/**
 * Void an authorization: release the reserved funds. 204 No Content on
 * success, like production, and fires PAYMENT.AUTHORIZATION.VOIDED.
 */
async function handleVoidAuthorization(
  authorizationId: string,
): Promise<EmulatorResponse> {
  const order = await orderForAuthorization(authorizationId);
  if (!order || order.status === "PENDING" || order.status === "APPROVED") {
    return notFound(`Authorization ${authorizationId} not found`);
  }
  if (order.status === "VOIDED") {
    return unprocessable(
      "AUTHORIZATION_VOIDED",
      `Authorization ${authorizationId} has already been voided.`,
    );
  }
  if (order.status !== "AUTHORIZED") {
    return unprocessable(
      "PREVIOUSLY_CAPTURED",
      `Authorization ${authorizationId} has been captured and can no longer be voided.`,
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
async function handleRefundCapture(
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
    return notFound(`Capture ${captureId} not found`);
  }

  if (order.status === "REFUNDED") {
    return unprocessable(
      "CAPTURE_FULLY_REFUNDED",
      `Capture ${captureId} has already been fully refunded.`,
    );
  }
  if (order.status === "PENDING_SETTLEMENT") {
    return unprocessable(
      "CAPTURE_STATUS_NOT_COMPLETED",
      `Cannot initiate a refund as capture ${captureId} is pending settlement (eCheck). Settle it first, then refund.`,
    );
  }
  if (order.status !== "COMPLETED" && order.status !== "PARTIALLY_REFUNDED") {
    return notFound(
      `Capture ${captureId} not found — order ${order.id} is ${order.status}, so nothing was captured.`,
    );
  }

  const alreadyRefunded = order.refundedAmount ?? 0;
  const remaining = Math.round((order.amount - alreadyRefunded) * 100) / 100;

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
      );
    }
    refundValue = Math.round(refundValue * 100) / 100;
    if (refundValue > remaining + 0.001) {
      return unprocessable(
        "REFUND_AMOUNT_EXCEEDED",
        `The refund amount must be less than or equal to the capture amount that has not yet been refunded. Remaining: ${remaining.toFixed(2)} ${order.currency}.`,
      );
    }
  }

  const newTotal = Math.round((alreadyRefunded + refundValue) * 100) / 100;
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
async function handleGetCapture(captureId: string): Promise<EmulatorResponse> {
  const orderId = orderIdForCapture(captureId);
  const order = orderId ? await getOrderById(orderId) : null;
  const status = order ? captureStatusFor(order) : null;
  if (!order || !status) {
    return notFound(`Capture ${captureId} not found`);
  }
  return { status: 200, body: captureFor(order, status) };
}

/**
 * `GET /v2/payments/authorizations/{id}`.
 * https://developer.paypal.com/docs/api/payments/v2/#authorizations_get
 */
async function handleGetAuthorization(
  authorizationId: string,
): Promise<EmulatorResponse> {
  const order = await orderForAuthorization(authorizationId);
  const status = order ? authorizationStatusFor(order) : null;
  if (!order || !status) {
    return notFound(`Authorization ${authorizationId} not found`);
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
async function handleGetRefund(refundId: string): Promise<EmulatorResponse> {
  const refund = parseRefundId(refundId);
  const order = refund ? await getOrderById(refund.orderId) : null;
  if (!refund || !order) return notFound(`Refund ${refundId} not found`);

  // A window the capture never reached is a refund that never happened.
  if ((order.refundedAmount ?? 0) + 0.001 < refund.totalRefunded) {
    return notFound(`Refund ${refundId} not found`);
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

// ─── Subscriptions ─────────────────────────────────────────────────────────────

/**
 * The stored subscriber, in Subscriptions v1's wire shape. One definition for
 * the create 201, the GET, and (via lib/emulator/events.ts) the
 * BILLING.SUBSCRIPTION.* resource.
 */
function subscriptionWire(sub: Subscriber): Record<string, unknown> {
  // The row keeps a date ("2026-04-01") or Studio's "—" for "not scheduled";
  // PayPal's next_billing_time is a timestamp, and absent when there is none.
  const nextBilling = Date.parse(sub.nextBillingDate);
  const scheduled = Number.isFinite(nextBilling)
    ? new Date(nextBilling).toISOString()
    : null;
  // Billing has not begun yet, so that scheduled date IS the subscription's
  // start_time — a create carrying a future start_time (#5) echoes it, and a
  // later GET of the same subscription reports the same value. Once billing
  // has started, start_time defaults to the create time, like PayPal's.
  const notYetBilling =
    sub.status === "APPROVAL_PENDING" || sub.status === "APPROVED";

  return buildSubscription({
    id: sub.id,
    planId: sub.planId,
    status: sub.status,
    email: sub.email,
    amount: sub.amount,
    currency: sub.currency,
    createTime: sub.createdAt,
    updateTime: nowIso(),
    ...(scheduled ? { nextBillingTime: scheduled } : {}),
    ...(scheduled && notYetBilling ? { startTime: scheduled } : {}),
  });
}

/**
 * Create returns APPROVAL_PENDING with an approve link, exactly like real
 * PayPal: a subscription only becomes ACTIVE (and only fires
 * BILLING.SUBSCRIPTION.ACTIVATED) after the buyer approves it. Offline the
 * approve link simulates the buyer — see handleApprove.
 *
 * `start_time` is honoured the way production does: a future start means the
 * buyer's approval does NOT start billing, so approval lands the
 * subscription in APPROVED and the first cycle waits for the date. That is
 * the only way APPROVED is reachable, and it is exactly how PayPal produces
 * it.
 */
async function handleCreateSubscription(body: Json): Promise<EmulatorResponse> {
  const planId = typeof body.plan_id === "string" ? body.plan_id : "";
  const subscriberObj = asObject(body.subscriber);
  const email =
    typeof subscriberObj.email_address === "string"
      ? subscriberObj.email_address
      : "buyer@personal.example.com";

  const plans = await getSyncedPlans().catch(() => []);
  const plan = plans.find((p) => p.id === planId);
  const id = `I-${randomId(12)}`;
  // A start_time in the future is the first billing date; anything else
  // (absent, unparseable, or already past) means billing starts on approval,
  // which is the "—" the row carries until then.
  const startTime =
    typeof body.start_time === "string" ? Date.parse(body.start_time) : NaN;
  const futureStart =
    !Number.isNaN(startTime) && startTime > Date.now()
      ? new Date(startTime).toISOString().slice(0, 10)
      : null;

  const subscriber: Subscriber = {
    id,
    planId,
    planName: plan?.name ?? "Mock Plan",
    email,
    status: "APPROVAL_PENDING",
    nextBillingDate: futureStart ?? "—",
    amount: plan?.price ?? 0,
    currency: plan?.currency ?? "USD",
    createdAt: nowIso(),
  };
  await upsertSubscriber(subscriber);

  // The buyer approval page mirrors real PayPal's return_url/cancel_url
  // redirects for subscriptions too.
  rememberApprovalContext(id, body.application_context);

  fireWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_CREATED, {
    id,
    type: "subscription",
    amount: subscriber.amount,
    currency: subscriber.currency,
    customer: email,
    planId,
    planName: subscriber.planName,
    status: "APPROVAL_PENDING",
  });

  // #5's future start_time is stored as the row's next billing date, and
  // subscriptionWire reads it back as `start_time` while billing has not
  // begun — so the create response and a later GET agree.
  return { status: 201, body: subscriptionWire(subscriber) };
}

async function handleGetSubscription(id: string): Promise<EmulatorResponse> {
  // Look the subscription up for real — returning ACTIVE for any id would
  // teach integrations that bad ids succeed, which real PayPal never does.
  const subscribers = await getSubscribers();
  const sub = subscribers.find((s) => s.id === id);
  if (!sub) return notFound(`Subscription ${id} not found`);

  return { status: 200, body: subscriptionWire(sub) };
}

/**
 * Revise a subscription onto a different plan — real PayPal's two-step flow:
 * POST /revise returns 200 with an approve link, the subscription STAYS on
 * the current plan, and only buyer approval applies the change (firing
 * BILLING.SUBSCRIPTION.UPDATED). Offline the approve link simulates the
 * buyer, exactly like create and order approval.
 */
async function handleReviseSubscription(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const sub = await getSubscriberById(id);
  if (!sub) return notFound(`Subscription ${id} not found`);

  if (sub.status !== "ACTIVE") {
    return unprocessable(
      "SUBSCRIPTION_STATUS_INVALID",
      `Invalid subscription status for REVISE action; expected ACTIVE, current status is ${sub.status}.`,
    );
  }

  const planId = typeof body.plan_id === "string" ? body.plan_id : "";
  if (!planId) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "plan_id is required to revise a subscription.",
    );
  }
  const plans = await getSyncedPlans().catch(() => []);
  const plan = plans.find((p) => p.id === planId);
  if (!plan) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      `Plan ${planId} does not exist.`,
    );
  }

  rememberPendingRevise(id, {
    planId: plan.id,
    planName: plan.name,
    price: plan.price,
    currency: plan.currency,
  });
  rememberApprovalContext(id, body.application_context);

  const base = getMockPublicUrl();
  return {
    status: 200,
    body: {
      plan_id: plan.id,
      plan_overridden: false,
      links: [
        selfLink(`${base}/v1/billing/subscriptions/${id}`),
        selfLink(`${base}/approve?token=${id}`, "approve", "GET"),
      ],
    },
  };
}

/**
 * Suspend / cancel / activate — the real Subscriptions v1 lifecycle
 * endpoints, with real PayPal's guards: `reason` is required on suspend and
 * cancel (it reaches the buyer's email and the subscription's history) and
 * optional on activate, while which statuses each action accepts comes from
 * SUBSCRIPTION_ACTION_ALLOWED_FROM — the same table the Subscriptions page
 * builds its buttons from, so the UI can never offer an action the emulator
 * (or PayPal) will refuse. Success is a 204 with no body, exactly like
 * production, and the matching BILLING.SUBSCRIPTION.* webhook fires.
 */
async function handleSubscriptionAction(
  id: string,
  action: "suspend" | "cancel" | "activate",
  body: Json,
): Promise<EmulatorResponse> {
  if (action !== "activate") {
    const invalid = validate([
      required(
        "/reason",
        body.reason,
        `The reason for ${action === "suspend" ? "suspending" : "cancelling"} the subscription.`,
      ),
    ]);
    if (invalid) return invalid;
  }

  const subscribers = await getSubscribers();
  const sub = subscribers.find((s) => s.id === id);
  if (!sub) return notFound(`Subscription ${id} not found`);

  const allowedFrom = SUBSCRIPTION_ACTION_ALLOWED_FROM[action];
  if (!(allowedFrom as readonly string[]).includes(sub.status)) {
    return unprocessable(
      "SUBSCRIPTION_STATUS_INVALID",
      `Invalid subscription status for ${action.toUpperCase()} action; ` +
        `expected ${allowedFrom.join(" or ")}, current status is ${sub.status}.`,
    );
  }

  const nextStatus =
    action === "suspend"
      ? ("SUSPENDED" as const)
      : action === "cancel"
        ? ("CANCELLED" as const)
        : ("ACTIVE" as const);
  await updateSubscriberStatus(id, nextStatus);

  const eventType =
    action === "suspend"
      ? WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED
      : action === "cancel"
        ? WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED
        : WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED;
  fireWebhook(eventType, {
    id: sub.id,
    type: "subscription",
    amount: sub.amount,
    currency: sub.currency,
    customer: sub.email,
    planId: sub.planId,
    planName: sub.planName,
    status: nextStatus,
  });

  // Real PayPal returns 204 No Content for all three lifecycle actions.
  return { status: 204, body: null };
}

// ─── Plans ─────────────────────────────────────────────────────────────────────

/** A stored plan in Subscriptions v1's wire shape, cycles included. */
function planWire(plan: BillingPlan): Record<string, unknown> {
  return buildPlan({
    id: plan.id,
    name: plan.name,
    description: plan.description,
    status: plan.status,
    billingCycles: buildBillingCycles({
      price: plan.price,
      currency: plan.currency,
      interval: plan.interval,
      intervalCount: plan.intervalCount,
      ...(plan.trial ? { trial: plan.trial } : {}),
    }),
    createTime: plan.createdAt,
  });
}

async function handleListPlans(): Promise<EmulatorResponse> {
  const plans = await getSyncedPlans().catch(() => []);
  return {
    status: 200,
    body: {
      plans: plans.map(planWire),
      total_items: plans.length,
      total_pages: 1,
    },
  };
}

/**
 * `GET /v1/billing/plans/{id}` — the plan its own `self` link points at.
 * https://developer.paypal.com/docs/api/subscriptions/v1/#plans_get
 */
async function handleGetPlan(id: string): Promise<EmulatorResponse> {
  const plans = await getSyncedPlans().catch(() => []);
  const plan = plans.find((p) => p.id === id);
  if (!plan) return notFound(`Plan ${id} not found`);
  return { status: 200, body: planWire(plan) };
}

/**
 * Create a billing plan — so trial (and regular) plans can be defined via
 * the same API shape production uses. Parses TRIAL and REGULAR billing
 * cycles; a TRIAL cycle's frequency × total_cycles becomes the trial length
 * in days.
 */
async function handleCreatePlan(body: Json): Promise<EmulatorResponse> {
  // Real PayPal validates the whole plan shape up front — product_id, name,
  // the billing cycles WITH their sequence numbers, and payment_preferences.
  // A plan created offline without them is a plan that 400s on sandbox.
  const cycles = Array.isArray(body.billing_cycles) ? body.billing_cycles : [];
  const invalid = validate([
    required(
      "/product_id",
      body.product_id,
      "The id of the product this plan bills for. Create it first via POST /v1/catalogs/products.",
    ),
    required("/name", body.name, "The plan name."),
    requiredList(
      "/billing_cycles",
      body.billing_cycles,
      "A plan must define at least one billing cycle.",
    ),
    ...cycles.map((cycle, index) =>
      required(
        `/billing_cycles/@sequence==${index + 1}/sequence`,
        asObject(cycle).sequence,
        "The order in which this cycle runs, starting at 1. Trial cycles come before the regular cycle.",
      ),
    ),
    required(
      "/payment_preferences",
      body.payment_preferences,
      "The payment preferences for the plan — auto_bill_outstanding, payment_failure_threshold, and friends.",
    ),
  ]);
  if (invalid) return invalid;

  const name = String(body.name);
  const productId = String(body.product_id).trim();
  if (!(await getProductById(productId))) {
    return unprocessable(
      "INVALID_RESOURCE_ID",
      `Product ${productId} does not exist. Create it first via POST /v1/catalogs/products.`,
      { field: "/product_id", location: "body" },
    );
  }

  const regular = cycles.map(asObject).find((c) => c.tenure_type === "REGULAR");
  if (!regular) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "billing_cycles must include a REGULAR cycle.",
      { field: "/billing_cycles", location: "body" },
    );
  }

  const cyclePrice = (c: Json): { value: number; currency: string } => {
    const scheme = asObject(c.pricing_scheme);
    const fixed = asObject(scheme.fixed_price);
    return {
      value: Number(fixed.value) || 0,
      currency:
        typeof fixed.currency_code === "string" ? fixed.currency_code : "USD",
    };
  };
  const cycleFrequency = (c: Json): { unit: string; count: number } => {
    const freq = asObject(c.frequency);
    return {
      unit:
        typeof freq.interval_unit === "string" ? freq.interval_unit : "MONTH",
      count: Number(freq.interval_count) || 1,
    };
  };

  const regularPrice = cyclePrice(regular);
  const regularFreq = cycleFrequency(regular);
  const interval = ["DAY", "WEEK", "MONTH", "YEAR"].includes(regularFreq.unit)
    ? (regularFreq.unit as BillingPlan["interval"])
    : "MONTH";

  const trialCycle = cycles
    .map(asObject)
    .find((c) => c.tenure_type === "TRIAL");
  let trial: BillingPlan["trial"];
  if (trialCycle) {
    const freq = cycleFrequency(trialCycle);
    const daysPerUnit =
      freq.unit === "DAY"
        ? 1
        : freq.unit === "WEEK"
          ? 7
          : freq.unit === "YEAR"
            ? 365
            : 30;
    const totalCycles = Number(trialCycle.total_cycles) || 1;
    trial = {
      price: cyclePrice(trialCycle).value,
      days: daysPerUnit * freq.count * totalCycles,
    };
  }

  // Real PayPal MINTS the plan id: `id` is not a field of the create request
  // (https://developer.paypal.com/docs/api/subscriptions/v1/#plans_create),
  // so an emulator that honoured any caller-supplied id taught an integration
  // to expect its own id back and then watched sandbox hand it a different
  // one. The one exception is Studio's OWN reserved namespace: catalog-as-code
  // derives P-OFFLINE-… ids (lib/catalog/ids.ts) precisely so an offline
  // catalog is reproducible across a database reset. Nothing an integration
  // would send can land in that namespace.
  const suppliedId =
    typeof body.id === "string" &&
    body.id.trim().startsWith(OFFLINE_PLAN_PREFIX)
      ? body.id.trim()
      : null;

  const plan: BillingPlan = {
    id: suppliedId ?? `P-${randomId(10)}`,
    name,
    description: typeof body.description === "string" ? body.description : "",
    price: regularPrice.value,
    currency: regularPrice.currency,
    interval,
    intervalCount: regularFreq.count,
    subscribers: 0,
    status: "ACTIVE",
    createdAt: nowIso(),
    ...(trial ? { trial } : {}),
  };
  await insertPlan(plan);

  return {
    status: 201,
    body: buildPlan({
      id: plan.id,
      productId,
      name: plan.name,
      description: plan.description,
      status: plan.status,
      // The cycles the caller declared, echoed as PayPal echoes them.
      billingCycles: cycles.map(asObject),
      createTime: plan.createdAt,
    }),
  };
}

/**
 * Update a plan's pricing in place — POST /v1/billing/plans/{id}/update-pricing-schemes.
 * Catalog apply uses it for a price edit so existing subscribers keep their
 * captured price while new signups get the new one. Real PayPal returns 204
 * No Content.
 */
async function handleUpdatePlanPricing(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const plans = await getSyncedPlans().catch(() => []);
  const plan = plans.find((p) => p.id === id);
  if (!plan) return notFound(`Plan ${id} not found`);

  const schemes = Array.isArray(body.pricing_schemes)
    ? body.pricing_schemes.map(asObject)
    : [];
  if (schemes.length === 0) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "pricing_schemes is required and must contain at least one scheme.",
    );
  }
  // The catalog sends a single scheme for the REGULAR cycle. Take its fixed
  // price as the plan's new price (the emulator models one regular price).
  const scheme = asObject(schemes[schemes.length - 1].pricing_scheme);
  const fixed = asObject(scheme.fixed_price);
  const value = Number(fixed.value);
  if (!Number.isFinite(value) || value < 0) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "pricing_scheme.fixed_price.value must be a non-negative number.",
    );
  }

  await setPlanPrice(id, Math.round(value * 100) / 100);
  return { status: 204, body: null };
}

/**
 * Patch a plan's mutable metadata — PATCH /v1/billing/plans/{id}.
 *
 * Real PayPal takes JSON-patch operations here and accepts four paths:
 * /name, /description, /payment_preferences/* and /taxes/percentage. The
 * catalog declares name and description, so those two are what this models;
 * any other path is refused rather than silently accepted, so an integration
 * can't learn a patch offline that a real 400 would reject.
 *
 * Plans only — the products PATCH is a separate endpoint the catalog doesn't
 * use (a product's name and description are left alone after create).
 */
async function handlePatchPlan(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const plans = await getSyncedPlans().catch(() => []);
  if (!plans.some((p) => p.id === id)) return notFound(`Plan ${id} not found`);

  // The patch body is a JSON ARRAY, not an object — readBody hands arrays
  // through unchanged.
  const operations: unknown[] = Array.isArray(body) ? body : [];
  if (operations.length === 0) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "A plan patch is a non-empty array of JSON-patch operations.",
    );
  }

  const fields: { name?: string; description?: string } = {};
  for (const raw of operations) {
    const op = asObject(raw);
    if (op.op !== "replace") {
      return unprocessable(
        "INVALID_PARAMETER_VALUE",
        `Unsupported patch op "${String(op.op)}" — plan fields are replaced.`,
      );
    }
    if (typeof op.value !== "string") {
      return unprocessable(
        "INVALID_PARAMETER_VALUE",
        `Patch value for "${String(op.path)}" must be a string.`,
      );
    }
    if (op.path === "/name") {
      if (!op.value.trim()) {
        return unprocessable(
          "INVALID_PARAMETER_VALUE",
          "name cannot be patched to an empty value.",
        );
      }
      fields.name = op.value;
    } else if (op.path === "/description") {
      fields.description = op.value;
    } else {
      return unprocessable(
        "INVALID_PATCH_PATH",
        `Path "${String(op.path)}" is not patchable on a plan — PayPal ` +
          "accepts /name and /description (plus payment_preferences and taxes, " +
          "which Studio's emulator does not model).",
      );
    }
  }

  await setPlanDetails(id, fields);
  return { status: 204, body: null };
}

/**
 * Activate / deactivate a plan — POST /v1/billing/plans/{id}/activate and
 * /deactivate. An INACTIVE plan takes no new subscriptions, which is what
 * makes it drift for catalog apply; reactivating keeps the id and every
 * existing subscriber. Real PayPal returns 204 No Content.
 */
async function handlePlanStatusAction(
  id: string,
  action: "activate" | "deactivate",
): Promise<EmulatorResponse> {
  const plans = await getSyncedPlans().catch(() => []);
  const plan = plans.find((p) => p.id === id);
  if (!plan) return notFound(`Plan ${id} not found`);

  const target = action === "activate" ? "ACTIVE" : "INACTIVE";
  if (plan.status === target) {
    return unprocessable(
      "PLAN_STATUS_INVALID",
      `Plan ${id} is already ${target}.`,
    );
  }
  await setPlanStatus(id, target);
  return { status: 204, body: null };
}

// ─── Catalog products ────────────────────────────────────────────────────────

async function handleCreateProduct(body: Json): Promise<EmulatorResponse> {
  const name = typeof body.name === "string" ? body.name : "";
  if (!name) {
    return unprocessable("INVALID_PARAMETER_VALUE", "name is required.");
  }

  // PayPal honors a caller-supplied product id (or generates a PROD-… one),
  // so the emulator does too — catalog-as-code sets a stable id derived from
  // the product key, identical across every environment. PayPal's documented
  // constraint on a supplied id is length (6–50); enforce it for parity.
  const suppliedId =
    typeof body.id === "string" && body.id.trim() ? body.id.trim() : null;
  if (suppliedId && (suppliedId.length < 6 || suppliedId.length > 50)) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "id must be 6–50 characters when supplied.",
    );
  }

  const product: Product = {
    id: suppliedId ?? `PROD-${randomId(12)}`,
    name,
    description: typeof body.description === "string" ? body.description : "",
    type: typeof body.type === "string" ? body.type : "SERVICE",
    category: typeof body.category === "string" ? body.category : "SOFTWARE",
    createdAt: nowIso(),
  };
  await insertProduct(product);

  return { status: 201, body: productWire(product) };
}

/** A stored product in the Catalog Products v1 wire shape. */
function productWire(product: Product): Record<string, unknown> {
  return buildProduct({
    id: product.id,
    name: product.name,
    description: product.description,
    type: product.type,
    category: product.category,
    createTime: product.createdAt,
  });
}

async function handleListProducts(): Promise<EmulatorResponse> {
  const products = await getSyncedProducts().catch(() => []);
  return {
    status: 200,
    body: {
      products: products.map(productWire),
      total_items: products.length,
      total_pages: 1,
    },
  };
}

/**
 * `GET /v1/catalogs/products/{id}` — the product its own `self` link points
 * at. https://developer.paypal.com/docs/api/catalog-products/v1/#products_get
 */
async function handleGetProduct(id: string): Promise<EmulatorResponse> {
  const product = await getProductById(id);
  if (!product) return notFound(`Product ${id} not found`);
  return { status: 200, body: productWire(product) };
}

// ─── Buyer approval ────────────────────────────────────────────────────────────

/**
 * Simulates the buyer approving an order. Offline there is no checkout UI, so
 * visiting the approve link (the `rel: "approve"` link on the create response)
 * flips the order to APPROVED — after which capture works, mirroring the real
 * create → approve → capture flow.
 */
async function handleApprove(
  token: string,
  wantsHtml: boolean,
): Promise<EmulatorResponse> {
  if (!token) {
    return notFound(
      "Missing token — expected /approve?token=<order or subscription id>",
    );
  }

  // A browser opening the approve link gets the buyer approval page (with
  // real Approve/Cancel buttons); scripts and SDKs (Accept: */*) keep the
  // instant-approve behaviour below.
  if (wantsHtml) {
    return {
      status: 302,
      headers: { Location: `/approve?token=${encodeURIComponent(token)}` },
      body: null,
    };
  }

  // Subscriptions: buyer approval activates, mirroring real PayPal's
  // APPROVAL_PENDING → (buyer approves) → ACTIVE + ACTIVATED webhook.
  if (token.startsWith("I-")) {
    const sub = await getSubscriberById(token);
    if (!sub) return notFound(`Subscription ${token} not found`);

    // A pending plan change (revise) — approval applies it.
    const revise = getPendingRevise(token);
    if (revise && sub.status === "ACTIVE") {
      await updateSubscriberPlan(token, {
        planId: revise.planId,
        planName: revise.planName,
        amount: revise.price,
        currency: revise.currency,
      });
      clearPendingRevise(token);
      fireWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED, {
        id: sub.id,
        type: "subscription",
        amount: revise.price,
        currency: revise.currency,
        customer: sub.email,
        planId: revise.planId,
        planName: revise.planName,
        status: "ACTIVE",
      });
      return {
        status: 200,
        body: {
          message: `Plan change approved — subscription ${token} is now on ${revise.planName} and BILLING.SUBSCRIPTION.UPDATED fired, exactly like production.`,
        },
      };
    }

    if (sub.status === "APPROVAL_PENDING") {
      // A future start_time (stored as the row's next billing date at create)
      // means the buyer's approval does NOT start billing: real PayPal parks
      // the subscription in APPROVED until the clock reaches the start, and
      // fires no ACTIVATED webhook until it activates. Offline, the row's
      // "Start billing" simulation stands in for that clock.
      const startsLater =
        sub.nextBillingDate !== "—" &&
        !Number.isNaN(Date.parse(sub.nextBillingDate)) &&
        Date.parse(sub.nextBillingDate) > Date.now();
      if (startsLater) {
        await updateSubscriberStatus(token, "APPROVED", sub.nextBillingDate);
        return {
          status: 200,
          body: {
            message: `Buyer approval simulated — subscription ${token} is APPROVED and billing starts on ${sub.nextBillingDate}. No BILLING.SUBSCRIPTION.ACTIVATED fires until PayPal activates it, exactly like production.`,
          },
        };
      }

      // Trial plans activate WITHOUT a payment: the next billing date is the
      // trial end, and the first real PAYMENT.SALE.COMPLETED only fires when
      // the trial converts (the row's "End trial" button, standing in for
      // the calendar).
      const plans = await getSyncedPlans().catch(() => []);
      const plan = plans.find((p) => p.id === sub.planId);
      const trialDays = plan?.trial?.days;
      const nextBilling = new Date(Date.now() + (trialDays ?? 30) * 86_400_000)
        .toISOString()
        .slice(0, 10);
      await updateSubscriberStatus(token, "ACTIVE", nextBilling);
      if (trialDays != null) {
        await setSubscriberTrialEnd(token, nextBilling);
      }
      fireWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED, {
        id: sub.id,
        type: "subscription",
        amount: sub.amount,
        currency: sub.currency,
        customer: sub.email,
        planId: sub.planId,
        planName: sub.planName,
        status: "ACTIVE",
      });
      return {
        status: 200,
        body: {
          message: `Buyer approval simulated — subscription ${token} is ACTIVE and BILLING.SUBSCRIPTION.ACTIVATED fired, exactly like production.`,
        },
      };
    }
    if (sub.status === "APPROVED") {
      return {
        status: 200,
        body: {
          message: `Subscription ${token} is already approved — billing starts on ${sub.nextBillingDate}.`,
        },
      };
    }
    if (sub.status === "ACTIVE") {
      return {
        status: 200,
        body: {
          message: `Subscription ${token} is already active — nothing to approve.`,
        },
      };
    }
    return {
      status: 200,
      body: {
        message: `Subscription ${token} is ${sub.status} — nothing to approve.`,
      },
    };
  }

  const order = await getOrderById(token);
  if (!order) return notFound(`Order ${token} not found`);

  if (order.status === "PENDING") {
    await setPaymentStatus(order.id, "APPROVED");
    return {
      status: 200,
      body: {
        message: `Buyer approval simulated — order ${order.id} is APPROVED. Call POST /v2/checkout/orders/${order.id}/capture next, exactly like production.`,
      },
    };
  }
  if (order.status === "APPROVED") {
    return {
      status: 200,
      body: {
        message: `Order ${order.id} is already approved — capture it next.`,
      },
    };
  }
  return {
    status: 200,
    body: {
      message: `Order ${order.id} is ${order.status} — nothing to approve.`,
    },
  };
}

// ─── Disputes (Customer Disputes v1) ─────────────────────────────────────────
//
// Buyers create real disputes, so there is no create API to mirror — Studio
// opens simulated ones (the .79 magic amount, or the Disputes page). The
// read/act surface matches production: list, get, accept-claim, and the
// sandbox-only adjudicate endpoint for settling either way.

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
async function handleListDisputes(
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

async function handleGetDispute(id: string): Promise<EmulatorResponse> {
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
async function handleAcceptClaim(id: string): Promise<EmulatorResponse> {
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
async function handleAdjudicateDispute(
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

// ─── Webhook endpoint management ─────────────────────────────────────────────
//
// The real Webhooks v1 management surface, so integrations that register
// their endpoints programmatically work offline. Note: offline DELIVERY
// still goes to STUDIO_FORWARD_URL — registered endpoints are stored and
// listable, matching how Studio's own UI manages them.

/** True only for an absolute http(s) URL — PayPal accepts nothing else. */
function isDeliverableUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

async function handleCreateWebhookEndpoint(
  body: Json,
): Promise<EmulatorResponse> {
  const invalid = validate([
    required(
      "/url",
      body.url,
      "The endpoint PayPal delivers events to. Real PayPal requires HTTPS; the emulator also accepts http:// for localhost work.",
    ),
    conforms(
      "/url",
      body.url,
      isDeliverableUrl,
      "The url must be an absolute http(s) URL.",
    ),
    requiredList(
      "/event_types",
      body.event_types,
      'The event types to subscribe to, e.g. [{ "name": "PAYMENT.CAPTURE.COMPLETED" }]. Use [{ "name": "*" }] for all of them.',
    ),
  ]);
  if (invalid) return invalid;

  const url = String(body.url);
  const eventTypes = (body.event_types as Array<{ name?: string }>)
    .map((event) => String(event?.name ?? ""))
    .filter(Boolean);

  const endpoint = {
    id: `WH-MOCK-EP-${randomId(10)}`,
    url,
    events: eventTypes.length > 0 ? eventTypes : ["*"],
    createdAt: nowIso(),
  };
  await insertWebhookEndpoint(endpoint);

  return {
    status: 201,
    body: buildWebhookEndpoint({
      id: endpoint.id,
      url: endpoint.url,
      events: endpoint.events,
      createTime: endpoint.createdAt,
    }),
  };
}

async function handleListWebhookEndpoints(): Promise<EmulatorResponse> {
  const endpoints = await getSyncedWebhookEndpoints();
  return {
    status: 200,
    body: {
      webhooks: endpoints.map((e) =>
        buildWebhookEndpoint({
          id: e.id,
          url: e.url,
          events: e.events,
          createTime: e.createdAt,
        }),
      ),
    },
  };
}

async function handleDeleteWebhookEndpoint(
  id: string,
): Promise<EmulatorResponse> {
  const endpoints = await getSyncedWebhookEndpoints();
  if (!endpoints.some((e) => e.id === id)) {
    return notFound(`Webhook ${id} not found`);
  }
  await removeWebhookEndpoint(id);
  return { status: 204, body: null };
}

// ─── Webhook event notifications ─────────────────────────────────────────────
//
// The two routes every delivery links to. Emitting `self` and `resend` links
// that 404 was the drift; serving them means a handler can re-read the event
// it was sent, and ask for it again.

/**
 * `GET /v1/notifications/webhooks-events/{id}` — the delivery as PayPal
 * stored it. Studio keeps the exact body it signed, so this returns the
 * envelope byte-for-byte rather than rebuilding it.
 * https://developer.paypal.com/docs/api/webhooks/v1/#event_get
 */
async function handleGetWebhookEvent(id: string): Promise<EmulatorResponse> {
  const event = await getEvent(id);
  if (!event) return notFound(`Webhook event ${id} not found`);

  const envelope: unknown = JSON.parse(event.rawBody);
  return { status: 200, body: envelope };
}

/**
 * `POST /v1/notifications/webhooks-events/{id}/resend` — re-deliver a stored
 * event to STUDIO_FORWARD_URL and record the attempt against it. 202
 * Accepted with no body, exactly like production: the delivery is
 * asynchronous, so the caller polls the event rather than reading a result
 * here.
 * https://developer.paypal.com/docs/api/webhooks/v1/#event_resend
 */
async function handleResendWebhookEvent(id: string): Promise<EmulatorResponse> {
  const event = await getEvent(id);
  if (!event) return notFound(`Webhook event ${id} not found`);

  // Fire-and-forget, like the webhooks the money-moving endpoints emit: a
  // slow handler must never stall the API response.
  resendWebhookDelivery(event.id, event.rawBody).catch(() => undefined);
  return { status: 202, body: null };
}

// ─── Webhook signature verification ─────────────────────────────────────────────

function handleVerifyWebhookSignature(body: Json): EmulatorResponse {
  // All seven fields are required at real PayPal, and an emulator that
  // answers SUCCESS to a request missing four of them is the worst possible
  // lie: the integration ships a verification call that can never pass.
  const invalid = validate([
    required(
      "/auth_algo",
      body.auth_algo,
      "The algorithm PayPal used to sign the delivery — the PAYPAL-AUTH-ALGO header.",
    ),
    required(
      "/cert_url",
      body.cert_url,
      "The signing certificate URL — the PAYPAL-CERT-URL header.",
    ),
    required(
      "/transmission_id",
      body.transmission_id,
      "The delivery's id — the PAYPAL-TRANSMISSION-ID header.",
    ),
    required(
      "/transmission_sig",
      body.transmission_sig,
      "The delivery's signature — the PAYPAL-TRANSMISSION-SIG header.",
    ),
    required(
      "/transmission_time",
      body.transmission_time,
      "The delivery's timestamp — the PAYPAL-TRANSMISSION-TIME header.",
    ),
    required(
      "/webhook_id",
      body.webhook_id,
      "The id of the webhook endpoint PayPal delivered to.",
    ),
    required(
      "/webhook_event",
      body.webhook_event,
      "The delivery body you received, unmodified.",
    ),
  ]);
  if (invalid) return invalid;

  // Studio signs every delivery with a deterministic HMAC, so this endpoint
  // does real work: an untampered delivery verifies SUCCESS, and ANY
  // modification — payload, transmission id, timestamp, signature — returns
  // FAILURE, exactly like production. (webhook_id and cert_url are required
  // but not checked: offline has no webhook registration and no certificate.)
  // Pass the parsed body you received as webhook_event, unmodified.
  const ok = verifyWebhookDelivery({
    transmissionId:
      typeof body.transmission_id === "string" ? body.transmission_id : "",
    transmissionTime:
      typeof body.transmission_time === "string" ? body.transmission_time : "",
    transmissionSig:
      typeof body.transmission_sig === "string" ? body.transmission_sig : "",
    webhookEvent: body.webhook_event,
  });
  return {
    status: 200,
    body: { verification_status: ok ? "SUCCESS" : "FAILURE" },
  };
}

// ─── Dispatch ────────────────────────────────────────────────────────────────

/**
 * Endpoints that answer without a bearer token: the token exchange itself,
 * and the buyer-approval link (a browser follows it, and the buyer has no
 * merchant credentials — at real PayPal this leg happens on paypal.com).
 */
const UNAUTHENTICATED_PATHS: Record<string, true> = {
  "v1/oauth2/token": true,
  approve: true,
};

/**
 * The 401 an HTTP request to `path` earns, or null when it may proceed.
 *
 * Exported because the route has to know the answer BEFORE it replays a
 * cached PayPal-Request-Id response: a replay that skipped the bearer check
 * would be a way to drive the emulator without ever exchanging credentials.
 */
export function emulatorAuthFailure(
  path: string,
  headers: Headers,
): EmulatorResponse | null {
  if (UNAUTHENTICATED_PATHS[path]) return null;
  const token = bearerToken(headers);
  return token && tokenIsValid(token) ? null : authenticationFailure();
}

export interface EmulatorRequestOptions {
  /** A browser asked for the approve link, so send it the approval page. */
  wantsHtml?: boolean;
  /**
   * The request's headers, when it arrived over HTTP. That is what the auth
   * gate reads. Studio's own in-process callers (server actions, the guided
   * journeys) pass none: they are not API clients holding credentials, they
   * run inside the emulator's own process.
   */
  headers?: Headers;
}

/**
 * Route an emulator request. `segments` is the path after /api/mock,
 * e.g. ["v2","checkout","orders"]. `query` carries the URL's search params
 * (used by the buyer-approval redirect).
 */
export async function handleEmulatorRequest(
  method: string,
  segments: string[],
  body: Json,
  query: URLSearchParams = new URLSearchParams(),
  options: EmulatorRequestOptions = {},
): Promise<EmulatorResponse> {
  const path = segments.join("/");

  // Auth gate — every PayPal endpoint but the token exchange is bearer
  // authenticated, including the ones that 404. An emulator that skips this
  // lets an integration be built with no token exchange at all, and then
  // sandbox 401s the very first call.
  if (options.headers) {
    const unauthenticated = emulatorAuthFailure(path, options.headers);
    if (unauthenticated) return unauthenticated;
  }

  // OAuth
  if (method === "POST" && path === "v1/oauth2/token") {
    return handleToken(body, options.headers ?? new Headers());
  }

  // Orders v2
  if (method === "POST" && path === "v2/checkout/orders") {
    return handleCreateOrder(body);
  }
  if (
    method === "POST" &&
    segments[0] === "v2" &&
    segments[1] === "checkout" &&
    segments[2] === "orders" &&
    segments[4] === "capture" &&
    segments.length === 5
  ) {
    return handleCaptureOrder(segments[3]);
  }
  if (
    method === "POST" &&
    segments[0] === "v2" &&
    segments[1] === "checkout" &&
    segments[2] === "orders" &&
    segments[4] === "authorize" &&
    segments.length === 5
  ) {
    return handleAuthorizeOrder(segments[3]);
  }
  if (
    method === "GET" &&
    segments[0] === "v2" &&
    segments[1] === "checkout" &&
    segments[2] === "orders" &&
    segments.length === 4
  ) {
    return handleGetOrder(segments[3]);
  }

  // Refunds
  if (
    method === "POST" &&
    segments[0] === "v2" &&
    segments[1] === "payments" &&
    segments[2] === "captures" &&
    segments[4] === "refund" &&
    segments.length === 5
  ) {
    return handleRefundCapture(segments[3], body);
  }

  // Authorizations (intent=AUTHORIZE flow)
  if (
    method === "POST" &&
    segments[0] === "v2" &&
    segments[1] === "payments" &&
    segments[2] === "authorizations" &&
    segments.length === 5 &&
    (segments[4] === "capture" || segments[4] === "void")
  ) {
    return segments[4] === "capture"
      ? handleCaptureAuthorization(segments[3])
      : handleVoidAuthorization(segments[3]);
  }
  if (
    method === "GET" &&
    segments[0] === "v2" &&
    segments[1] === "payments" &&
    segments.length === 4 &&
    (segments[2] === "captures" ||
      segments[2] === "authorizations" ||
      segments[2] === "refunds")
  ) {
    return segments[2] === "captures"
      ? handleGetCapture(segments[3])
      : segments[2] === "authorizations"
        ? handleGetAuthorization(segments[3])
        : handleGetRefund(segments[3]);
  }

  // Subscriptions — v1 only, exactly like the real API. Accepting v2 here
  // would train integrations on a path that 404s against real PayPal.
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "subscriptions" &&
    segments.length === 3
  ) {
    return handleCreateSubscription(body);
  }
  if (
    method === "GET" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "subscriptions" &&
    segments.length === 4
  ) {
    return handleGetSubscription(segments[3]);
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "subscriptions" &&
    segments.length === 5 &&
    (segments[4] === "suspend" ||
      segments[4] === "cancel" ||
      segments[4] === "activate")
  ) {
    return handleSubscriptionAction(
      segments[3],
      segments[4] as "suspend" | "cancel" | "activate",
      body,
    );
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "subscriptions" &&
    segments.length === 5 &&
    segments[4] === "revise"
  ) {
    return handleReviseSubscription(segments[3], body);
  }

  // Plans
  if (
    method === "GET" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "plans" &&
    segments.length === 3
  ) {
    return handleListPlans();
  }
  if (
    method === "GET" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "plans" &&
    segments.length === 4
  ) {
    return handleGetPlan(segments[3]);
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "plans" &&
    segments.length === 3
  ) {
    return handleCreatePlan(body);
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "plans" &&
    segments.length === 5 &&
    segments[4] === "update-pricing-schemes"
  ) {
    return handleUpdatePlanPricing(segments[3], body);
  }
  if (
    method === "PATCH" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "plans" &&
    segments.length === 4
  ) {
    return handlePatchPlan(segments[3], body);
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "plans" &&
    segments.length === 5 &&
    (segments[4] === "activate" || segments[4] === "deactivate")
  ) {
    return handlePlanStatusAction(
      segments[3],
      segments[4] as "activate" | "deactivate",
    );
  }

  // Catalog products
  if (method === "POST" && path === "v1/catalogs/products") {
    return handleCreateProduct(body);
  }
  if (method === "GET" && path === "v1/catalogs/products") {
    return handleListProducts();
  }
  if (
    method === "GET" &&
    segments[0] === "v1" &&
    segments[1] === "catalogs" &&
    segments[2] === "products" &&
    segments.length === 4
  ) {
    return handleGetProduct(segments[3]);
  }

  // Disputes (Customer Disputes v1)
  if (method === "GET" && path === "v1/customer/disputes") {
    return handleListDisputes(query);
  }
  if (
    method === "GET" &&
    segments[0] === "v1" &&
    segments[1] === "customer" &&
    segments[2] === "disputes" &&
    segments.length === 4
  ) {
    return handleGetDispute(segments[3]);
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "customer" &&
    segments[2] === "disputes" &&
    segments.length === 5 &&
    segments[4] === "accept-claim"
  ) {
    return handleAcceptClaim(segments[3]);
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "customer" &&
    segments[2] === "disputes" &&
    segments.length === 5 &&
    segments[4] === "adjudicate"
  ) {
    return handleAdjudicateDispute(segments[3], body);
  }

  // Webhook endpoint management
  if (method === "POST" && path === "v1/notifications/webhooks") {
    return handleCreateWebhookEndpoint(body);
  }
  if (method === "GET" && path === "v1/notifications/webhooks") {
    return handleListWebhookEndpoints();
  }
  if (
    method === "DELETE" &&
    segments[0] === "v1" &&
    segments[1] === "notifications" &&
    segments[2] === "webhooks" &&
    segments.length === 4
  ) {
    return handleDeleteWebhookEndpoint(segments[3]);
  }

  // Webhook event notifications — the links every delivery carries
  if (
    method === "GET" &&
    segments[0] === "v1" &&
    segments[1] === "notifications" &&
    segments[2] === "webhooks-events" &&
    segments.length === 4
  ) {
    return handleGetWebhookEvent(segments[3]);
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "notifications" &&
    segments[2] === "webhooks-events" &&
    segments.length === 5 &&
    segments[4] === "resend"
  ) {
    return handleResendWebhookEvent(segments[3]);
  }

  // Webhook signature verification
  if (
    method === "POST" &&
    path === "v1/notifications/verify-webhook-signature"
  ) {
    return handleVerifyWebhookSignature(body);
  }

  // Buyer approval — visiting the approve link approves the order
  if (method === "GET" && path === "approve") {
    return handleApprove(query.get("token") ?? "", options.wantsHtml ?? false);
  }

  return notFound(`No mock handler for ${method} /${path}`);
}
