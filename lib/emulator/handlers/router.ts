/**
 * The emulator's router: path matching, dispatch and the 404.
 *
 * `segments` is the path after /api/mock — e.g. ["v2","checkout","orders"] —
 * matched against the real PayPal routes, exactly as literally as production
 * does: a v2 subscriptions path 404s here because it 404s there.
 *
 * This is the only module that knows about every API module, and the API
 * modules know nothing about it or about each other: the dependency
 * direction is router → per-API handler → wire/events/failures/stores.
 *
 * Reached through lib/emulator/handlers.ts, the public entry.
 */

import {
  bearerToken,
  insufficientPermissions,
  restAuthFailure,
  tokenRecord,
} from "@/lib/emulator/auth";
import { CERT_PATH } from "@/lib/emulator/cert";
import { asObject, notFound, type EmulatorResponse } from "@/lib/emulator/wire";
import {
  isLegacyPaymentsV1Segments,
  PAYMENTS_V1_UPGRADE_GUIDE,
} from "@/lib/paypal-errors";
import {
  documentedBody,
  findOperation,
  operationLinkDecoration,
  specValidationFailure,
} from "@/lib/emulator/openapi";
import { MALFORMED_BODY } from "@/lib/emulator/openapi/schema";
import { invalid, invalidRequest } from "@/lib/emulator/validate";
import { mockResponseFailure } from "@/lib/emulator/failures";
import {
  requestPreference,
  shapeForPreference,
  VOID_OPERATION,
  voidRepresentation,
} from "@/lib/emulator/prefer";
import { handleToken } from "@/lib/emulator/handlers/oauth";
import {
  handleUserInfo,
  USER_INFO_PATHS,
  userInfoAuthFailure,
} from "@/lib/emulator/handlers/identity";
import {
  handleAuthorizeOrder,
  handleCaptureOrder,
  handleCreateOrder,
  handleGetOrder,
  handlePatchOrder,
} from "@/lib/emulator/handlers/orders";
import {
  handleCaptureAuthorization,
  handleFindEligibleMethods,
  handleGetAuthorization,
  handleGetCapture,
  handleGetRefund,
  handleRefundCapture,
  handleVoidAuthorization,
} from "@/lib/emulator/handlers/payments";
import {
  handleCaptureSubscription,
  handleCreateSubscription,
  handleGetSubscription,
  handleListSubscriptionTransactions,
  handlePatchSubscription,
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
  handlePatchProduct,
  handlePlanStatusAction,
  handleUpdatePlanPricing,
} from "@/lib/emulator/handlers/plans";
import { handleApprove } from "@/lib/emulator/handlers/approve";
import {
  handleAcceptClaim,
  handleAcceptOffer,
  handleAdjudicateDispute,
  handleEscalateDispute,
  handleGetDispute,
  handleListDisputes,
  handleMakeOffer,
  handleProvideEvidence,
  handleSendDisputeMessage,
} from "@/lib/emulator/handlers/disputes";
import {
  handleAddTracking,
  handlePatchTracker,
} from "@/lib/emulator/handlers/tracking";
import {
  handleCreateWebhookEndpoint,
  handleDeleteWebhookEndpoint,
  handleGetWebhookCert,
  handleGetWebhookEndpoint,
  handleGetWebhookEvent,
  handleListWebhookEndpoints,
  handlePatchWebhookEndpoint,
  handleResendWebhookEvent,
  handleVerifyWebhookSignature,
} from "@/lib/emulator/handlers/webhooks";
import {
  handleCancelInvoice,
  handleCreateInvoice,
  handleGenerateInvoiceNumber,
  handleGenerateInvoiceQrCode,
  handleGetInvoice,
  handleListInvoices,
  handleRecordInvoicePayment,
  handleSendInvoice,
  handleUpdateInvoice,
} from "@/lib/emulator/handlers/invoicing";
import {
  handleCancelPayoutItem,
  handleCreatePayout,
  handleGetPayout,
  handleGetPayoutItem,
} from "@/lib/emulator/handlers/payouts";
import {
  handleCreatePaymentToken,
  handleCreateSetupToken,
  handleDeletePaymentToken,
  handleGetPaymentToken,
  handleGetSetupToken,
  handleListPaymentTokens,
} from "@/lib/emulator/handlers/vault";
import { handleGetBalances } from "@/lib/emulator/handlers/reporting";
import type { DisputeDocument } from "@/types";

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
 * The webhook signing certificates, which carry an id in the path and so
 * cannot be listed above. Unauthenticated for the same reason PayPal's
 * certificate CDN is: a handler fetches the cert URL in the middle of
 * verifying a delivery, holding no merchant credentials.
 */
const UNAUTHENTICATED_PREFIX = `${CERT_PATH}/`;

/**
 * The 401 an HTTP request to `path` earns, or null when it may proceed.
 *
 * Exported because the route has to know the answer BEFORE it replays a
 * cached PayPal-Request-Id response: a replay that skipped the bearer check
 * would be a way to drive the emulator without ever exchanging credentials.
 *
 * WHICH 401 depends on what the caller sent, not on what the route wanted:
 * `restAuthFailure` (lib/emulator/auth.ts) tells a missing header from a
 * token PayPal never minted from client credentials sent to the wrong
 * endpoint, because PayPal answers those three differently and a client's
 * error branch has to cope with all three.
 *
 * The token's KIND decides the rest (#983). The user-info paths take only a
 * Log in with PayPal login token (handlers/identity.ts); every other route
 * takes only a merchant client-credentials token, and answers a login token
 * with a 403, so a token that identifies a user can never move money.
 */
export function emulatorAuthFailure(
  path: string,
  headers: Headers,
): EmulatorResponse | null {
  if (UNAUTHENTICATED_PATHS[path]) return null;
  if (path.startsWith(UNAUTHENTICATED_PREFIX)) return null;
  if (Object.hasOwn(USER_INFO_PATHS, path)) return userInfoAuthFailure(headers);
  const token = bearerToken(headers);
  const record = token ? tokenRecord(token) : null;
  if (record === null) return restAuthFailure(headers);
  return record.kind === "merchant" ? null : insufficientPermissions();
}

export interface EmulatorRequestOptions {
  /** A browser asked for the approve link, so send it the approval page. */
  wantsHtml?: boolean;
  /**
   * The request's headers, when it arrived over HTTP. That is what the auth
   * gate reads. PayPal Emulator's own in-process callers, which are the server
   * actions, pass none: they are not API clients holding credentials, they
   * run inside the emulator's own process. Test Lab's scripted scenarios
   * used to be in that list and no longer are: they go through the recording
   * proxy now, so they arrive here over HTTP with a bearer token like any
   * other client, which is what makes their activity recorded evidence
   * (#444).
   */
  headers?: Headers;
  /** Whether the body is distinct from an absent or explicit `null` body. */
  bodyPresent?: boolean;
  /**
   * The METADATA of the files a multipart request carried — PayPal's
   * dispute evidence and message endpoints are multipart, with the JSON in
   * an `input` part and one part per document. The bytes are read for their
   * length and dropped; PayPal Emulator stores no uploads (see readBody in
   * app/api/mock/[...path]/route.ts).
   */
  documents?: DisputeDocument[];
}

/** `SegmentTuple<3>` is `[string, string, string]`. */
type SegmentTuple<
  N extends number,
  Acc extends string[] = [],
> = Acc["length"] extends N ? Acc : SegmentTuple<N, [...Acc, string]>;

/**
 * The `segments.length === N` test every route below performs, as a type
 * predicate. The runtime check is unchanged; narrowing to a fixed-length
 * tuple is what tells the compiler that `segments[3]` inside the branch is a
 * `string` and not a `string | undefined`, so the ids handed to handlers
 * never need a non-null assertion.
 */
function hasSegments<N extends number>(
  segments: string[],
  length: N,
): segments is SegmentTuple<N> {
  return segments.length === length;
}

/**
 * Route an emulator request. `segments` is the path after /api/mock,
 * e.g. ["v2","checkout","orders"]. `sent` is the parsed JSON body, whatever
 * JSON type it parsed into. `query` carries the URL's search params (used by
 * the buyer-approval redirect).
 */
export async function handleEmulatorRequest(
  method: string,
  segments: string[],
  sent: unknown,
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

  // Prefer gate — which body a success answers with: the whole resource for
  // `return=representation`, and otherwise the minimal one PayPal defaults
  // to (lib/emulator/prefer.ts). Only an HTTP request carries the header; an
  // in-process caller passes none and gets the full body, though none of
  // PayPal Emulator's in-process callers reaches a Prefer operation today (see the
  // header of lib/emulator/prefer.ts).
  // A header sandbox refuses is refused before the body is read, which is
  // where sandbox refuses it (measured, #847), so this precedes the spec gate.
  const preferred = options.headers
    ? requestPreference(
        findOperation(method, segments)?.id ?? null,
        options.headers,
      )
    : null;
  if (preferred && "refusal" in preferred) return preferred.refusal;

  const answer = await dispatch(method, segments, sent, query, options);
  if (!preferred) return answer;
  // The void's handler answers 204 whatever was asked; its representation is
  // the authorization it leaves behind.
  if (
    preferred.operation === VOID_OPERATION &&
    preferred.preference === "representation" &&
    answer.status === 204 &&
    hasSegments(segments, 5)
  ) {
    const read = await handleGetAuthorization(segments[3]);
    return read.status === 200 ? voidRepresentation(read) : answer;
  }
  return shapeForPreference(preferred, answer);
}

/**
 * Everything past the auth and Prefer gates: the spec gate, then the handler
 * the method and path name.
 */
async function dispatch(
  method: string,
  segments: string[],
  sent: unknown,
  query: URLSearchParams,
  options: EmulatorRequestOptions,
): Promise<EmulatorResponse> {
  const path = segments.join("/");

  // Spec gate — the request is validated against PayPal's own published
  // OpenAPI document for this operation before any handler runs, exactly
  // where production validates it. Routes PayPal publishes no contract for
  // (the token exchange, the approve leg) pass through untouched.
  const refused = specValidationFailure(method, segments, sent, query);
  if (refused) return refused;
  // This operation owns a measured body envelope that differs from the
  // generic scalar fallback below, and it distinguishes an absent body from
  // an explicit empty object. Dispatch it with the parsed value and presence.
  if (method === "POST" && path === "v2/payments/find-eligible-methods") {
    return handleFindEligibleMethods(sent, options.bodyPresent ?? true);
  }
  // A JSON scalar as the whole body (`"x"`, `1`, `true`) is the request
  // deserializer's refusal: `400 INVALID_REQUEST` with
  // `/ MALFORMED_REQUEST_JSON`, on every family sandbox was asked (#707).
  // The gate above answers it in its family's envelope wherever it holds
  // the route's body schema; a route it does not gate answers it here, at
  // the same pointer, rather than handing a handler a string it would read
  // as an empty object. Payouts v1 was measured too and answers the same
  // detail in its own VALIDATION_ERROR envelope, which every Payouts
  // refusal here already differs on.
  if (sent === null || typeof sent !== "object") {
    const operation = findOperation(method, segments);
    return invalidRequest(
      [invalid("MALFORMED_REQUEST_JSON", "/", MALFORMED_BODY)],
      operation === null ? "method" : operationLinkDecoration(operation),
    );
  }
  // What the handlers see of an accepted body: the fields PayPal's document
  // declares, and no others, because sandbox accepts an undocumented field
  // and keeps none of it (#378). Every handler below reads `body`, never
  // `sent`. A JSON Patch `value` is free-form, so the handlers that store an
  // object from one narrow it the same way where they write it (see
  // documentedBody). None of them can store or echo a key PayPal would not
  // answer.
  const body = documentedBody(method, segments, asObject(sent));

  // Negative-testing gate — PayPal's own `PayPal-Mock-Response` header, which
  // names the error to simulate. It sits AFTER the spec gate so a malformed
  // request still earns its real 400 (mocking an error is not a licence to
  // send nonsense) and BEFORE dispatch, which is what makes the header beat a
  // magic amount when a request carries both.
  // https://developer.paypal.com/tools/sandbox/negative-testing/request-headers/
  const mocked = mockResponseFailure(method, segments, options.headers);
  if (mocked) return mocked;

  // OAuth
  if (method === "POST" && path === "v1/oauth2/token") {
    return handleToken(body, options.headers ?? new Headers());
  }

  // Identity v1 — Log in with PayPal's user info (handlers/identity.ts)
  if (method === "GET" && Object.hasOwn(USER_INFO_PATHS, path)) {
    return handleUserInfo(options.headers ?? new Headers());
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
    hasSegments(segments, 5)
  ) {
    return handleCaptureOrder(segments[3]);
  }
  if (
    method === "POST" &&
    segments[0] === "v2" &&
    segments[1] === "checkout" &&
    segments[2] === "orders" &&
    segments[4] === "authorize" &&
    hasSegments(segments, 5)
  ) {
    return handleAuthorizeOrder(segments[3]);
  }
  if (
    method === "GET" &&
    segments[0] === "v2" &&
    segments[1] === "checkout" &&
    segments[2] === "orders" &&
    hasSegments(segments, 4)
  ) {
    return handleGetOrder(segments[3]);
  }
  if (
    method === "PATCH" &&
    segments[0] === "v2" &&
    segments[1] === "checkout" &&
    segments[2] === "orders" &&
    hasSegments(segments, 4)
  ) {
    // The one endpoint whose body is a JSON Patch ARRAY, not an object.
    return handlePatchOrder(segments[3], body);
  }

  // Orders v2 — shipment tracking (handlers/tracking.ts)
  if (
    method === "POST" &&
    segments[0] === "v2" &&
    segments[1] === "checkout" &&
    segments[2] === "orders" &&
    segments[4] === "track" &&
    hasSegments(segments, 5)
  ) {
    return handleAddTracking(segments[3], body);
  }
  if (
    method === "PATCH" &&
    segments[0] === "v2" &&
    segments[1] === "checkout" &&
    segments[2] === "orders" &&
    segments[4] === "trackers" &&
    hasSegments(segments, 6)
  ) {
    // A JSON-patch array arrives as the body, exactly as
    // PATCH /v1/billing/plans does — handlePatchTracker narrows it.
    return handlePatchTracker(segments[3], segments[5], body);
  }

  // Refunds
  if (
    method === "POST" &&
    segments[0] === "v2" &&
    segments[1] === "payments" &&
    segments[2] === "captures" &&
    segments[4] === "refund" &&
    hasSegments(segments, 5)
  ) {
    return handleRefundCapture(segments[3], body);
  }

  // Authorizations (intent=AUTHORIZE flow)
  if (
    method === "POST" &&
    segments[0] === "v2" &&
    segments[1] === "payments" &&
    segments[2] === "authorizations" &&
    hasSegments(segments, 5) &&
    (segments[4] === "capture" || segments[4] === "void")
  ) {
    return segments[4] === "capture"
      ? handleCaptureAuthorization(segments[3], body)
      : handleVoidAuthorization(segments[3]);
  }
  if (
    method === "GET" &&
    segments[0] === "v2" &&
    segments[1] === "payments" &&
    hasSegments(segments, 4) &&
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
    hasSegments(segments, 3)
  ) {
    return handleCreateSubscription(body);
  }
  if (
    method === "GET" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "subscriptions" &&
    hasSegments(segments, 4)
  ) {
    return handleGetSubscription(segments[3]);
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "subscriptions" &&
    hasSegments(segments, 5) &&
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
    hasSegments(segments, 5) &&
    segments[4] === "revise"
  ) {
    return handleReviseSubscription(segments[3], body);
  }
  if (
    method === "PATCH" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "subscriptions" &&
    hasSegments(segments, 4)
  ) {
    return handlePatchSubscription(segments[3], body);
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "subscriptions" &&
    hasSegments(segments, 5) &&
    segments[4] === "capture"
  ) {
    return handleCaptureSubscription(segments[3], body);
  }
  if (
    method === "GET" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "subscriptions" &&
    hasSegments(segments, 5) &&
    segments[4] === "transactions"
  ) {
    return handleListSubscriptionTransactions(segments[3], query);
  }

  // Plans
  if (
    method === "GET" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "plans" &&
    hasSegments(segments, 3)
  ) {
    return handleListPlans(query);
  }
  if (
    method === "GET" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "plans" &&
    hasSegments(segments, 4)
  ) {
    return handleGetPlan(segments[3]);
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "plans" &&
    hasSegments(segments, 3)
  ) {
    return handleCreatePlan(body);
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "plans" &&
    hasSegments(segments, 5) &&
    segments[4] === "update-pricing-schemes"
  ) {
    return handleUpdatePlanPricing(segments[3], body);
  }
  if (
    method === "PATCH" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "plans" &&
    hasSegments(segments, 4)
  ) {
    return handlePatchPlan(segments[3], body);
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "billing" &&
    segments[2] === "plans" &&
    hasSegments(segments, 5) &&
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
    hasSegments(segments, 4)
  ) {
    return handleGetProduct(segments[3]);
  }
  if (
    method === "PATCH" &&
    segments[0] === "v1" &&
    segments[1] === "catalogs" &&
    segments[2] === "products" &&
    hasSegments(segments, 4)
  ) {
    // A JSON-patch array, like the plan and webhook patches.
    return handlePatchProduct(segments[3], body);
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
    hasSegments(segments, 4)
  ) {
    return handleGetDispute(segments[3]);
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "customer" &&
    segments[2] === "disputes" &&
    hasSegments(segments, 5) &&
    segments[4] === "accept-claim"
  ) {
    return handleAcceptClaim(segments[3]);
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "customer" &&
    segments[2] === "disputes" &&
    hasSegments(segments, 5) &&
    segments[4] === "adjudicate"
  ) {
    return handleAdjudicateDispute(segments[3], body);
  }
  // The merchant's responses to an open dispute, and the buyer's answer to
  // an offer. `documents` carries the uploaded files' METADATA when the
  // request arrived as multipart — the bytes are never stored.
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "customer" &&
    segments[2] === "disputes" &&
    hasSegments(segments, 5)
  ) {
    const disputeId = segments[3];
    switch (segments[4]) {
      case "provide-evidence":
        return handleProvideEvidence(disputeId, body, options.documents);
      case "send-message":
        return handleSendDisputeMessage(disputeId, body, options.documents);
      case "make-offer":
        return handleMakeOffer(disputeId, body);
      case "accept-offer":
        return handleAcceptOffer(disputeId, body);
      case "escalate":
        return handleEscalateDispute(disputeId, body);
    }
  }

  // Webhook endpoint management
  if (method === "POST" && path === "v1/notifications/webhooks") {
    return handleCreateWebhookEndpoint(body);
  }
  if (method === "GET" && path === "v1/notifications/webhooks") {
    return handleListWebhookEndpoints();
  }
  if (
    method === "GET" &&
    segments[0] === "v1" &&
    segments[1] === "notifications" &&
    segments[2] === "webhooks" &&
    hasSegments(segments, 4)
  ) {
    return handleGetWebhookEndpoint(segments[3]);
  }
  if (
    method === "PATCH" &&
    segments[0] === "v1" &&
    segments[1] === "notifications" &&
    segments[2] === "webhooks" &&
    hasSegments(segments, 4)
  ) {
    // A JSON-patch array arrives as the body, exactly as
    // PATCH /v1/billing/plans does — handlePatchWebhookEndpoint narrows it.
    return handlePatchWebhookEndpoint(segments[3], body);
  }
  if (
    method === "DELETE" &&
    segments[0] === "v1" &&
    segments[1] === "notifications" &&
    segments[2] === "webhooks" &&
    hasSegments(segments, 4)
  ) {
    return handleDeleteWebhookEndpoint(segments[3]);
  }

  // Webhook event notifications — the links every delivery carries
  if (
    method === "GET" &&
    segments[0] === "v1" &&
    segments[1] === "notifications" &&
    segments[2] === "webhooks-events" &&
    hasSegments(segments, 4)
  ) {
    return handleGetWebhookEvent(segments[3]);
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "notifications" &&
    segments[2] === "webhooks-events" &&
    hasSegments(segments, 5) &&
    segments[4] === "resend"
  ) {
    return handleResendWebhookEvent(segments[3]);
  }

  // The signing certificate a delivery's PAYPAL-CERT-URL points at
  if (
    method === "GET" &&
    segments[0] === "v1" &&
    segments[1] === "notifications" &&
    segments[2] === "certs" &&
    hasSegments(segments, 4)
  ) {
    return handleGetWebhookCert(segments[3], options.headers);
  }

  // Webhook signature verification
  if (
    method === "POST" &&
    path === "v1/notifications/verify-webhook-signature"
  ) {
    return handleVerifyWebhookSignature(body, options.headers);
  }

  // Invoicing v2
  if (
    method === "POST" &&
    path === "v2/invoicing/generate-next-invoice-number"
  ) {
    return handleGenerateInvoiceNumber();
  }
  if (method === "POST" && path === "v2/invoicing/invoices") {
    return handleCreateInvoice(body);
  }
  if (method === "GET" && path === "v2/invoicing/invoices") {
    return handleListInvoices(query);
  }
  if (
    segments[0] === "v2" &&
    segments[1] === "invoicing" &&
    segments[2] === "invoices" &&
    hasSegments(segments, 4) &&
    (method === "GET" || method === "PUT")
  ) {
    return method === "GET"
      ? handleGetInvoice(segments[3])
      : handleUpdateInvoice(segments[3], body);
  }
  if (
    method === "POST" &&
    segments[0] === "v2" &&
    segments[1] === "invoicing" &&
    segments[2] === "invoices" &&
    hasSegments(segments, 5)
  ) {
    if (segments[4] === "send") return handleSendInvoice(segments[3]);
    if (segments[4] === "cancel") return handleCancelInvoice(segments[3]);
    if (segments[4] === "payments") {
      return handleRecordInvoicePayment(segments[3], body);
    }
    if (segments[4] === "generate-qr-code") {
      return handleGenerateInvoiceQrCode(segments[3], body);
    }
  }

  // Payouts v1
  if (method === "POST" && path === "v1/payments/payouts") {
    return handleCreatePayout(body);
  }
  if (
    method === "GET" &&
    segments[0] === "v1" &&
    segments[1] === "payments" &&
    segments[2] === "payouts" &&
    hasSegments(segments, 4)
  ) {
    return handleGetPayout(segments[3]);
  }
  if (
    method === "GET" &&
    segments[0] === "v1" &&
    segments[1] === "payments" &&
    segments[2] === "payouts-item" &&
    hasSegments(segments, 4)
  ) {
    return handleGetPayoutItem(segments[3]);
  }
  if (
    method === "POST" &&
    segments[0] === "v1" &&
    segments[1] === "payments" &&
    segments[2] === "payouts-item" &&
    hasSegments(segments, 5) &&
    segments[4] === "cancel"
  ) {
    return handleCancelPayoutItem(segments[3]);
  }

  // Payment Method Tokens v3 — the vault (handlers/vault.ts)
  if (
    segments[0] === "v3" &&
    segments[1] === "vault" &&
    segments[2] === "setup-tokens"
  ) {
    if (method === "POST" && hasSegments(segments, 3)) {
      return handleCreateSetupToken(body);
    }
    if (method === "GET" && hasSegments(segments, 4)) {
      return handleGetSetupToken(segments[3]);
    }
  }
  if (
    segments[0] === "v3" &&
    segments[1] === "vault" &&
    segments[2] === "payment-tokens"
  ) {
    if (hasSegments(segments, 3)) {
      if (method === "POST") return handleCreatePaymentToken(body);
      if (method === "GET") return handleListPaymentTokens(query);
    }
    if (hasSegments(segments, 4)) {
      if (method === "GET") return handleGetPaymentToken(segments[3]);
      if (method === "DELETE") return handleDeletePaymentToken(segments[3]);
    }
  }

  // Transaction Search v1 — balances (handlers/reporting.ts)
  if (method === "GET" && path === "v1/reporting/balances") {
    return handleGetBalances(query);
  }

  // Buyer approval — visiting the approve link approves the order
  if (method === "GET" && path === "approve") {
    return handleApprove(query.get("token") ?? "", options.wantsHtml ?? false);
  }

  // A Payments v1 call keeps the same 404, name, details and links, and the
  // message keeps its prefix (tests and the docs detect "unserved" by it); it
  // only goes on to say why, because a 404 alone reads as a bad id (#1032).
  const unserved = `No mock handler for ${method} /${path}`;
  return notFound(
    isLegacyPaymentsV1Segments(segments)
      ? `${unserved}. PayPal has deprecated Payments v1 and the emulator does not serve it: Orders v2 and Payments v2 replace it. Upgrade guide: ${PAYMENTS_V1_UPGRADE_GUIDE}`
      : unserved,
  );
}
