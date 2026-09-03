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
  authorizationIdFor,
  captureIdFor,
  emitWebhook,
  type EmulatorResource,
} from "@/lib/emulator/events";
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
import { WEBHOOK_EVENTS } from "@/types";
import type { BillingPlan, Order, Product, Subscriber } from "@/types";

export interface EmulatorResponse {
  status: number;
  body: unknown;
  /** Extra response headers (e.g. Retry-After on a simulated 429). */
  headers?: Record<string, string>;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

function asObject(value: unknown): Json {
  return value && typeof value === "object" ? (value as Json) : {};
}

function randomId(length: number): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let out = "";
  for (let i = 0; i < length; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function nowIso(): string {
  return new Date().toISOString();
}

function selfLink(href: string, rel = "self", method = "GET") {
  return { href, rel, method };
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

function notFound(message: string): EmulatorResponse {
  return {
    status: 404,
    body: {
      name: "RESOURCE_NOT_FOUND",
      message,
      debug_id: `mock-${randomId(12)}`,
    },
  };
}

/** PayPal-shaped 422 business-validation error. */
function unprocessable(issue: string, description: string): EmulatorResponse {
  return {
    status: 422,
    body: {
      name: "UNPROCESSABLE_ENTITY",
      details: [{ issue, description }],
      message:
        "The requested action could not be performed, semantically incorrect, or failed business validation.",
      debug_id: `mock-${randomId(12)}`,
    },
  };
}

/** PayPal-shaped 429, including the Retry-After header real PayPal sends. */
function rateLimited(): EmulatorResponse {
  return {
    status: 429,
    headers: { "Retry-After": "1" },
    body: {
      name: "RATE_LIMIT_REACHED",
      message:
        "Too many requests. Blocked due to rate limiting. (Simulated by the " +
        "magic amount ending .29 — retry with backoff; the retry will succeed.)",
      debug_id: `mock-${randomId(12)}`,
    },
  };
}

/** PayPal-shaped 500. */
function serverError(): EmulatorResponse {
  return {
    status: 500,
    body: {
      name: "INTERNAL_SERVER_ERROR",
      message:
        "An internal server error has occurred. (Simulated by the magic " +
        "amount ending .59 — retry; the retry will succeed.)",
      debug_id: `mock-${randomId(12)}`,
    },
  };
}

// ─── Auth ────────────────────────────────────────────────────────────────────

function handleToken(): EmulatorResponse {
  return {
    status: 200,
    body: {
      scope: "https://uri.paypal.com/services/payments/payment",
      access_token: `OFFLINE-${randomId(24)}`,
      token_type: "Bearer",
      app_id: "APP-STUDIO-OFFLINE",
      expires_in: 32400,
      nonce: nowIso(),
    },
  };
}

// ─── Orders v2 ─────────────────────────────────────────────────────────────────

async function handleCreateOrder(body: Json): Promise<EmulatorResponse> {
  const intent = body.intent === "AUTHORIZE" ? "AUTHORIZE" : "CAPTURE";
  const units = Array.isArray(body.purchase_units) ? body.purchase_units : [];
  const firstUnit = asObject(units[0]);
  const amountObj = asObject(firstUnit.amount);
  const value = typeof amountObj.value === "string" ? amountObj.value : "10.00";
  const currency =
    typeof amountObj.currency_code === "string"
      ? amountObj.currency_code
      : "USD";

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

  const base = getMockPublicUrl();
  return {
    status: 201,
    body: {
      id,
      status: "CREATED",
      intent,
      purchase_units: [{ amount: { currency_code: currency, value } }],
      links: [
        selfLink(`${base}/v2/checkout/orders/${id}`),
        selfLink(`${base}/approve?token=${id}`, "approve", "GET"),
        selfLink(`${base}/v2/checkout/orders/${id}/capture`, "capture", "POST"),
      ],
    },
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
      ? "COMPLETED"
      : order.status === "APPROVED"
        ? "APPROVED"
        : order.status === "VOIDED"
          ? "VOIDED"
          : "CREATED";
  return {
    status: 200,
    body: {
      id: order.id,
      status: wireStatus,
      intent: order.intent,
      purchase_units: [
        {
          amount: {
            currency_code: order.currency,
            value: order.amount.toFixed(2),
          },
          ...(order.status === "AUTHORIZED" && {
            payments: {
              authorizations: [
                {
                  id: authorizationIdFor(order.id),
                  status: "CREATED",
                  amount: {
                    currency_code: order.currency,
                    value: order.amount.toFixed(2),
                  },
                },
              ],
            },
          }),
        },
      ],
    },
  };
}

async function handleCaptureOrder(id: string): Promise<EmulatorResponse> {
  const order = await getOrderById(id);
  if (!order) return notFound(`Order ${id} not found`);

  // Intent gate — capturing an AUTHORIZE-intent order directly is a
  // different flow: authorize first, then capture the authorization.
  if (order.intent === "AUTHORIZE") {
    return unprocessable(
      "UNSUPPORTED_INTENT",
      `Order ${id} was created with intent AUTHORIZE. Call POST ` +
        `/v2/checkout/orders/${id}/authorize, then capture the returned ` +
        `authorization via POST /v2/payments/authorizations/{auth_id}/capture.`,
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
  const value = order.amount.toFixed(2);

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

    return {
      status: 201,
      body: {
        id: order.id,
        status: "COMPLETED",
        purchase_units: [
          {
            payments: {
              captures: [
                {
                  id: captureId,
                  status: "DECLINED",
                  amount: { currency_code: order.currency, value },
                  final_capture: true,
                },
              ],
            },
          },
        ],
        payer: { email_address: order.customer },
      },
    };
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

    return {
      status: 201,
      body: {
        id: order.id,
        status: "COMPLETED",
        purchase_units: [
          {
            payments: {
              captures: [
                {
                  id: captureId,
                  status: "PENDING",
                  status_details: { reason: "ECHECK" },
                  amount: { currency_code: order.currency, value },
                  final_capture: true,
                },
              ],
            },
          },
        ],
        payer: { email_address: order.customer },
      },
    };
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

  return {
    status: 201,
    body: {
      id: order.id,
      status: "COMPLETED",
      purchase_units: [
        {
          payments: {
            captures: [
              {
                id: captureId,
                status: "COMPLETED",
                amount: { currency_code: order.currency, value },
                final_capture: true,
              },
            ],
          },
        },
      ],
      payer: { email_address: order.customer },
    },
  };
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
      "UNSUPPORTED_INTENT",
      `Order ${id} was created with intent CAPTURE — call POST ` +
        `/v2/checkout/orders/${id}/capture instead.`,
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
  const authorizationId = authorizationIdFor(order.id);

  fireWebhook(WEBHOOK_EVENTS.AUTHORIZATION_CREATED, {
    id: order.id,
    type: "order",
    amount: order.amount,
    currency: order.currency,
    customer: order.customer,
  });

  return {
    status: 201,
    body: {
      id: order.id,
      status: "COMPLETED",
      purchase_units: [
        {
          payments: {
            authorizations: [
              {
                id: authorizationId,
                status: "CREATED",
                amount: {
                  currency_code: order.currency,
                  value: order.amount.toFixed(2),
                },
                expiration_time: new Date(
                  Date.now() + 29 * 24 * 60 * 60 * 1000,
                ).toISOString(),
              },
            ],
          },
        },
      ],
      payer: { email_address: order.customer },
    },
  };
}

/** Resolve AUTH-X back to its order, or null for foreign/unknown ids. */
async function orderForAuthorization(authorizationId: string) {
  const orderId = authorizationId.startsWith("AUTH-")
    ? `ORD-${authorizationId.slice(5)}`
    : authorizationId;
  return getOrderById(orderId);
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
  const value = order.amount.toFixed(2);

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
    return {
      status: 201,
      body: {
        id: captureId,
        status: "DECLINED",
        amount: { currency_code: order.currency, value },
        final_capture: true,
        supplementary_data: { related_ids: { order_id: order.id } },
      },
    };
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

  return {
    status: 201,
    body: {
      id: captureId,
      status: "COMPLETED",
      amount: { currency_code: order.currency, value },
      final_capture: true,
      supplementary_data: { related_ids: { order_id: order.id } },
    },
  };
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
  // straight back to the order. A bare order id is accepted too.
  const orderId = captureId.startsWith("CAP-")
    ? `ORD-${captureId.slice(4)}`
    : captureId;
  const order = await getOrderById(orderId);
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

  fireWebhook(WEBHOOK_EVENTS.CAPTURE_REFUNDED, {
    id: order.id,
    type: "order",
    amount: order.amount,
    currency: order.currency,
    customer: order.customer,
    captureId: captureIdFor(order.id),
    refundAmount: refundValue,
  });

  return {
    status: 201,
    body: {
      id: `REF-${randomId(8)}`,
      status: "COMPLETED",
      amount: {
        currency_code: order.currency,
        value: refundValue.toFixed(2),
      },
    },
  };
}

// ─── Subscriptions ─────────────────────────────────────────────────────────────

/**
 * Create returns APPROVAL_PENDING with an approve link, exactly like real
 * PayPal: a subscription only becomes ACTIVE (and only fires
 * BILLING.SUBSCRIPTION.ACTIVATED) after the buyer approves it. Offline the
 * approve link simulates the buyer — see handleApprove.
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

  const subscriber: Subscriber = {
    id,
    planId,
    planName: plan?.name ?? "Mock Plan",
    email,
    status: "APPROVAL_PENDING",
    nextBillingDate: "—",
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

  const base = getMockPublicUrl();
  return {
    status: 201,
    body: {
      id,
      status: "APPROVAL_PENDING",
      plan_id: planId,
      subscriber: { email_address: email },
      links: [
        selfLink(`${base}/v1/billing/subscriptions/${id}`),
        selfLink(`${base}/approve?token=${id}`, "approve", "GET"),
      ],
    },
  };
}

async function handleGetSubscription(id: string): Promise<EmulatorResponse> {
  // Look the subscription up for real — returning ACTIVE for any id would
  // teach integrations that bad ids succeed, which real PayPal never does.
  const subscribers = await getSubscribers();
  const sub = subscribers.find((s) => s.id === id);
  if (!sub) return notFound(`Subscription ${id} not found`);

  return {
    status: 200,
    body: {
      id: sub.id,
      status: sub.status,
      plan_id: sub.planId,
      subscriber: { email_address: sub.email },
      links: [selfLink(`${getMockPublicUrl()}/v1/billing/subscriptions/${id}`)],
    },
  };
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
 * endpoints, with real PayPal's guards: only an ACTIVE subscription can be
 * suspended, only a SUSPENDED one activated, and cancellation is terminal.
 * Success is a 204 with no body, exactly like production, and the matching
 * BILLING.SUBSCRIPTION.* webhook fires.
 */
async function handleSubscriptionAction(
  id: string,
  action: "suspend" | "cancel" | "activate",
): Promise<EmulatorResponse> {
  const subscribers = await getSubscribers();
  const sub = subscribers.find((s) => s.id === id);
  if (!sub) return notFound(`Subscription ${id} not found`);

  const allowedFrom: Record<typeof action, string[]> = {
    suspend: ["ACTIVE"],
    // Real PayPal lets a merchant cancel a not-yet-approved subscription too.
    cancel: ["APPROVAL_PENDING", "ACTIVE", "SUSPENDED"],
    activate: ["SUSPENDED"],
  };
  if (!allowedFrom[action].includes(sub.status)) {
    return unprocessable(
      "SUBSCRIPTION_STATUS_INVALID",
      `Invalid subscription status for ${action.toUpperCase()} action; ` +
        `expected ${allowedFrom[action].join(" or ")}, current status is ${sub.status}.`,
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

async function handleListPlans(): Promise<EmulatorResponse> {
  const plans = await getSyncedPlans().catch(() => []);
  return {
    status: 200,
    body: {
      plans: plans.map((p) => ({
        id: p.id,
        name: p.name,
        description: p.description,
        status: p.status,
        billing_cycles: [
          ...(p.trial
            ? [
                {
                  tenure_type: "TRIAL",
                  total_cycles: 1,
                  frequency: {
                    interval_unit: "DAY",
                    interval_count: p.trial.days,
                  },
                  pricing_scheme: {
                    fixed_price: {
                      value: p.trial.price.toFixed(2),
                      currency_code: p.currency,
                    },
                  },
                },
              ]
            : []),
          {
            tenure_type: "REGULAR",
            frequency: {
              interval_unit: p.interval,
              interval_count: p.intervalCount,
            },
            pricing_scheme: {
              fixed_price: {
                value: p.price.toFixed(2),
                currency_code: p.currency,
              },
            },
          },
        ],
      })),
      total_items: plans.length,
      total_pages: 1,
    },
  };
}

/**
 * Create a billing plan — so trial (and regular) plans can be defined via
 * the same API shape production uses. Parses TRIAL and REGULAR billing
 * cycles; a TRIAL cycle's frequency × total_cycles becomes the trial length
 * in days.
 */
async function handleCreatePlan(body: Json): Promise<EmulatorResponse> {
  const name = typeof body.name === "string" ? body.name : "";
  if (!name) {
    return unprocessable("INVALID_PARAMETER_VALUE", "name is required.");
  }

  // Real PayPal REQUIRES product_id on plan create and 422s when it's missing
  // or unknown. Enforcing both here keeps the offline→sandbox promise honest:
  // a plan-create that succeeds offline also succeeds on sandbox.
  const productId =
    typeof body.product_id === "string" && body.product_id.trim()
      ? body.product_id
      : undefined;
  if (!productId) {
    return unprocessable(
      "MISSING_REQUIRED_PARAMETER",
      "product_id is required. Create the product first via POST /v1/catalogs/products, then reference its id.",
    );
  }
  if (!(await getProductById(productId))) {
    return unprocessable(
      "INVALID_RESOURCE_ID",
      `Product ${productId} does not exist. Create it first via POST /v1/catalogs/products.`,
    );
  }

  const cycles = Array.isArray(body.billing_cycles) ? body.billing_cycles : [];
  const regular = cycles.map(asObject).find((c) => c.tenure_type === "REGULAR");
  if (!regular) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "billing_cycles must include a REGULAR cycle.",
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

  // Real PayPal generates the plan id and ignores any id you send. Offline is
  // Studio's own emulator, so it honors a caller-supplied id — that's what lets
  // catalog-as-code use deterministic offline ids (P-OFFLINE-…) that survive a
  // DB reset. A random id is minted when none is given, exactly as before.
  const suppliedId =
    typeof body.id === "string" && body.id.trim() ? body.id.trim() : null;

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
    body: {
      id: plan.id,
      ...(productId ? { product_id: productId } : {}),
      name: plan.name,
      status: "ACTIVE",
      billing_cycles: cycles,
      links: [selfLink(`${getMockPublicUrl()}/v1/billing/plans/${plan.id}`)],
    },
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

  return {
    status: 201,
    body: {
      id: product.id,
      name: product.name,
      description: product.description,
      type: product.type,
      category: product.category,
      create_time: product.createdAt,
      links: [
        selfLink(`${getMockPublicUrl()}/v1/catalogs/products/${product.id}`),
      ],
    },
  };
}

async function handleListProducts(): Promise<EmulatorResponse> {
  const products = await getSyncedProducts().catch(() => []);
  return {
    status: 200,
    body: {
      products: products.map((p) => ({
        id: p.id,
        name: p.name,
        description: p.description,
        create_time: p.createdAt,
        links: [selfLink(`${getMockPublicUrl()}/v1/catalogs/products/${p.id}`)],
      })),
      total_items: products.length,
      total_pages: 1,
    },
  };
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
  return {
    dispute_id: d.id,
    reason: d.reason,
    status: d.status,
    dispute_life_cycle_stage: d.lifeCycleStage,
    ...(d.outcome && { dispute_outcome: { outcome_code: d.outcome } }),
    dispute_amount: { value: d.amount.toFixed(2), currency_code: d.currency },
    disputed_transactions: [
      { seller_transaction_id: d.transactionId, buyer: { email: d.customer } },
    ],
    create_time: d.createdAt,
    update_time: d.updatedAt,
    links: [selfLink(`${getMockPublicUrl()}/v1/customer/disputes/${d.id}`)],
  };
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

async function handleListDisputes(): Promise<EmulatorResponse> {
  const disputes = await getDisputes();
  return { status: 200, body: { items: disputes.map(disputeToWire) } };
}

async function handleGetDispute(id: string): Promise<EmulatorResponse> {
  const dispute = await getDisputeById(id);
  if (!dispute) return notFound(`Dispute ${id} not found`);
  return { status: 200, body: disputeToWire(dispute) };
}

/** Accept liability — resolves in the buyer's favour and refunds. */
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
  return { status: 200, body: { links: [] } };
}

/** Sandbox-only adjudicate endpoint — settle a dispute either way. */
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
  return { status: 204, body: null };
}

// ─── Webhook endpoint management ─────────────────────────────────────────────
//
// The real Webhooks v1 management surface, so integrations that register
// their endpoints programmatically work offline. Note: offline DELIVERY
// still goes to STUDIO_FORWARD_URL — registered endpoints are stored and
// listable, matching how Studio's own UI manages them.

async function handleCreateWebhookEndpoint(
  body: Json,
): Promise<EmulatorResponse> {
  const url = typeof body.url === "string" ? body.url : "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("bad protocol");
    }
  } catch {
    return {
      status: 400,
      body: {
        name: "VALIDATION_ERROR",
        message: "url must be a valid http(s) URL.",
        debug_id: `mock-${randomId(12)}`,
      },
    };
  }

  const eventTypes = Array.isArray(body.event_types)
    ? (body.event_types as Array<{ name?: string }>)
        .map((e) => String(e?.name ?? ""))
        .filter(Boolean)
    : [];

  const endpoint = {
    id: `WH-MOCK-EP-${randomId(10)}`,
    url,
    events: eventTypes.length > 0 ? eventTypes : ["*"],
    createdAt: nowIso(),
  };
  await insertWebhookEndpoint(endpoint);

  return {
    status: 201,
    body: {
      id: endpoint.id,
      url: endpoint.url,
      event_types: endpoint.events.map((name) => ({ name })),
    },
  };
}

async function handleListWebhookEndpoints(): Promise<EmulatorResponse> {
  const endpoints = await getSyncedWebhookEndpoints();
  return {
    status: 200,
    body: {
      webhooks: endpoints.map((e) => ({
        id: e.id,
        url: e.url,
        event_types: e.events.map((name) => ({ name })),
        create_time: e.createdAt,
      })),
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

// ─── Webhook signature verification ─────────────────────────────────────────────

function handleVerifyWebhookSignature(body: Json): EmulatorResponse {
  // Studio signs every delivery with a deterministic HMAC, so this endpoint
  // does real work: an untampered delivery verifies SUCCESS, and ANY
  // modification — payload, transmission id, timestamp, signature — returns
  // FAILURE, exactly like production. (webhook_id is accepted but not
  // checked: offline has no webhook registration.) Pass the parsed body you
  // received as webhook_event, unmodified.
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
 * Route an emulator request. `segments` is the path after /api/mock,
 * e.g. ["v2","checkout","orders"]. `query` carries the URL's search params
 * (used by the buyer-approval redirect).
 */
export async function handleEmulatorRequest(
  method: string,
  segments: string[],
  body: Json,
  query: URLSearchParams = new URLSearchParams(),
  options: { wantsHtml?: boolean } = {},
): Promise<EmulatorResponse> {
  const path = segments.join("/");

  // OAuth
  if (method === "POST" && path === "v1/oauth2/token") return handleToken();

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
    segments[2] === "plans"
  ) {
    return handleListPlans();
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

  // Disputes (Customer Disputes v1)
  if (method === "GET" && path === "v1/customer/disputes") {
    return handleListDisputes();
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
