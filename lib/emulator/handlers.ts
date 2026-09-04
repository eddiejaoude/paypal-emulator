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
  getOrderById,
  setPaymentStatus,
  getSyncedWebhookEndpoints,
  insertWebhookEndpoint,
  removeWebhookEndpoint,
} from "@/lib/sync-store";
import { fireWebhook, resendWebhookDelivery } from "@/lib/emulator/events";
import { getEvent } from "@/lib/webhook-store";
import { verifyWebhookDelivery } from "@/lib/emulator/signature";
import {
  getDisputes,
  getDisputeById,
  updateDispute,
} from "@/lib/dispute-store";
import type { Dispute } from "@/types";
import { getMockPublicUrl } from "@/lib/env";
import { WEBHOOK_EVENTS } from "@/types";
import {
  authenticationFailure,
  bearerToken,
  tokenIsValid,
} from "@/lib/emulator/auth";
import {
  conforms,
  required,
  requiredList,
  validate,
} from "@/lib/emulator/validate";
import {
  buildDispute,
  buildWebhookEndpoint,
  captureIdFor,
  disputeStateFor,
  notFound,
  nowIso,
  randomId,
  selfLink,
  unprocessable,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import { handleToken } from "@/lib/emulator/handlers/oauth";
import { openDisputeForOrder } from "@/lib/emulator/handlers/open-dispute";
import {
  handleAuthorizeOrder,
  handleCaptureOrder,
  handleCreateOrder,
  handleGetOrder,
} from "@/lib/emulator/handlers/orders";
import {
  handleCaptureAuthorization,
  handleGetAuthorization,
  handleGetCapture,
  handleGetRefund,
  handleRefundCapture,
  handleVoidAuthorization,
} from "@/lib/emulator/handlers/payments";
import {
  handleCreateSubscription,
  handleGetSubscription,
  handleReviseSubscription,
  handleSubscriptionAction,
} from "@/lib/emulator/handlers/subscriptions";
import {
  handleCreatePlan,
  handleCreateProduct,
  handleGetPlan,
  handleGetProduct,
  handleListPlans,
  handleListProducts,
  handlePatchPlan,
  handlePlanStatusAction,
  handleUpdatePlanPricing,
} from "@/lib/emulator/handlers/plans";
import { handleApprove } from "@/lib/emulator/handlers/approve";

// The public entry re-exports what Studio's own callers import (see the
// module doc): the dispute writer the Disputes page and the journeys use.
export { openDisputeForOrder };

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
