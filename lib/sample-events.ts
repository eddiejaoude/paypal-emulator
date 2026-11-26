/**
 * The sample webhook-event catalog — single source of truth for both:
 *   • the offline seeder (lib/emulator/seed.ts writes these into the store)
 *   • the static pre-sync fallback (lib/mock.ts derives WebhookEvent shapes)
 *
 * Timestamps are relative to "now" so the samples never look stale, and the
 * ids/resources reference the seeded sample orders and subscribers so handler
 * lookups resolve against real rows.
 *
 * Every payload is assembled by the SAME builders the emulator's REST
 * handlers and webhook engine use (lib/emulator/wire.ts), so a seeded sample
 * and a live delivery of the same event type are identical objects — envelope
 * fields (event_version, create_time, summary, resource_version, links)
 * included. Hand-written fixtures are how the catalogue drifted from the
 * emulator in the first place.
 */

import type { ReceivedEvent } from "@/lib/webhook-store";
import type { ForwardAttemptResponse } from "@/lib/webhook-policy";
import { extractEventRefs, toWebhookEvent } from "@/lib/event-mapping";
import { signWebhookDelivery } from "@/lib/emulator/signature";
import {
  buildAuthorization,
  buildCapture,
  buildDispute,
  buildEventEnvelope,
  buildOrder,
  buildRefund,
  buildSale,
  buildSubscription,
  refundIdFor,
} from "@/lib/emulator/wire";
import {
  SAMPLE_AUTHORIZATIONS,
  SAMPLE_CAPTURES,
  SAMPLE_DISPUTES,
  SAMPLE_EMAILS,
  SAMPLE_EVENTS,
  SAMPLE_ORDERS,
  SAMPLE_PLANS,
  SAMPLE_SALES,
  SAMPLE_SUBSCRIBERS,
} from "@/lib/sample-ids";
import { WEBHOOK_EVENTS } from "@/types";
import type { WebhookEvent } from "@/types";

const SEED_FORWARD_URL = "http://localhost:3000/api/webhooks/paypal";

function daysAgo(d: number, h = 0, m = 0): string {
  return new Date(
    Date.now() - (d * 86_400 + h * 3_600 + m * 60) * 1000,
  ).toISOString();
}

function seedHeaders(
  id: string,
  t: string,
  rawBody: string,
): Record<string, string> {
  return {
    "content-type": "application/json",
    "paypal-transmission-id": id,
    "paypal-auth-algo": "SHA256withRSA",
    "paypal-cert-url":
      "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42",
    // Really signed — replaying a seeded event verifies against the emulator
    "paypal-transmission-sig": signWebhookDelivery(id, t, rawBody),
    "paypal-transmission-time": t,
  };
}

/**
 * A handler's JSON answer as an attempt stores it (ForwardAttemptResponse,
 * #1220): every seeded attempt that got a status carries one, because a
 * fresh install's samples were never recorded before answers were kept.
 */
function jsonAnswer(body: string): ForwardAttemptResponse {
  return {
    body,
    truncated: false,
    contentType: "application/json",
    headers: { "content-type": "application/json" },
  };
}

/** What the sample handler answers a delivery it accepted. */
const ACCEPTED = jsonAnswer('{"received":true}');

function ok(
  id: string,
  t: string,
  latencyMs: number,
): ReceivedEvent["attempts"] {
  return [
    {
      timestamp: t,
      targetUrl: SEED_FORWARD_URL,
      status: 200,
      latencyMs,
      response: ACCEPTED,
    },
  ];
}

/**
 * Assemble a seeded event: the resource is wrapped in the same envelope
 * buildWebhookEnvelope produces for a live delivery, the rawBody is
 * stringified once, and the headers are signed over that exact string — so
 * replaying a seeded delivery verifies SUCCESS against the emulator like any
 * live delivery would.
 */
function sampleEvent(opts: {
  id: string;
  type: string;
  receivedAt: string;
  resourceType: string;
  resource: Record<string, unknown>;
  forwarded: boolean;
  attempts: ReceivedEvent["attempts"];
}): ReceivedEvent {
  const rawBody = JSON.stringify(
    buildEventEnvelope({
      eventId: opts.id,
      eventType: opts.type,
      resourceType: opts.resourceType,
      resource: opts.resource,
      createTime: opts.receivedAt,
      summary: `${opts.type}: mock event from PayPal Emulator`,
    }),
  );
  return {
    id: opts.id,
    type: opts.type,
    receivedAt: opts.receivedAt,
    // The same ids the store extracts at insert time, so a sample rendered
    // straight from this catalogue (before it has been seeded) carries the
    // resource ids the feed and the timelines match on.
    ...extractEventRefs(rawBody),
    headers: seedHeaders(opts.id, opts.receivedAt, rawBody),
    rawBody,
    forwarded: opts.forwarded,
    attempts: opts.attempts,
    // Signed above with PayPal Emulator's offline key over this exact body — so the
    // feed reports what these are rather than calling them "unverified".
    verification: "paypal-emulator-signed",
    origin: "local",
    // Samples represent history that has already shaped the seeded data.
    processed: true,
  };
}

const T1 = daysAgo(0, 2);
const T2 = daysAgo(1, 3);
const T3 = daysAgo(2, 1);
const T4 = daysAgo(3, 4);
const T5 = daysAgo(4, 2);
const T6 = daysAgo(5, 1);
const T7 = daysAgo(6, 5);
const T8 = daysAgo(2, 8);
const T9 = daysAgo(2, 7);
const T10 = daysAgo(0, 4);
const T11 = daysAgo(1, 1);
const T12 = daysAgo(5, 2);
const T13 = daysAgo(3, 6);

/**
 * A complete, realistic set of received events covering every common type.
 *
 * A function, not a constant, because every `build*` call below composes
 * HATEOAS links from `getMockPublicUrl()`, which answers from
 * `PAYPAL_EMULATOR_MOCK_URL`. Built at module load, those links froze that answer for
 * the whole process, three modules away from any `process.env` and so
 * invisible to the env-lazy audit until it was iterated to a fixpoint (#286,
 * found in review of #305). Rebuilding per call costs nothing measurable:
 * the callers are the offline seeder and the pre-sync fallback.
 */
export function sampleReceivedEvents(): ReceivedEvent[] {
  return [
    sampleEvent({
      id: SAMPLE_EVENTS.captureCompleted,
      type: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      receivedAt: T1,
      resourceType: "capture",
      resource: buildCapture({
        captureId: SAMPLE_CAPTURES.chenCaptured,
        orderId: SAMPLE_ORDERS.chenCaptured,
        status: "COMPLETED",
        amount: 149.99,
        currency: "USD",
        createTime: T1,
      }),
      forwarded: true,
      attempts: ok(SAMPLE_EVENTS.captureCompleted, T1, 38),
    }),
    sampleEvent({
      id: SAMPLE_EVENTS.subscriptionActivated,
      type: WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      receivedAt: T2,
      resourceType: "subscription",
      resource: buildSubscription({
        id: SAMPLE_SUBSCRIBERS.chen,
        planId: SAMPLE_PLANS.proMonthly,
        status: "ACTIVE",
        email: SAMPLE_EMAILS.chen,
        price: { amount: 29, currency: "USD" },
        createTime: T2,
      }),
      forwarded: true,
      attempts: ok(SAMPLE_EVENTS.subscriptionActivated, T2, 55),
    }),
    sampleEvent({
      id: SAMPLE_EVENTS.captureDenied,
      type: WEBHOOK_EVENTS.CAPTURE_DENIED,
      receivedAt: T3,
      resourceType: "capture",
      resource: buildCapture({
        captureId: SAMPLE_CAPTURES.obiDeclined,
        orderId: SAMPLE_ORDERS.obiPending,
        status: "DECLINED",
        amount: 79,
        currency: "USD",
        createTime: T3,
      }),
      forwarded: false,
      attempts: [
        {
          timestamp: T3,
          targetUrl: SEED_FORWARD_URL,
          status: 500,
          latencyMs: 120,
          // What a handler's 500 really leaves behind: its answer, not an
          // error line. `error` is only ever transport text (#1220).
          response: jsonAnswer('{"error":"Internal Server Error"}'),
        },
      ],
    }),
    // Subscription payments arrive as PAYMENT.SALE.COMPLETED (a v1 sale) with
    // the subscription id in billing_agreement_id — there is no
    // BILLING.SUBSCRIPTION.PAYMENT.COMPLETED event in PayPal's catalogue.
    sampleEvent({
      id: SAMPLE_EVENTS.saleCompleted,
      type: WEBHOOK_EVENTS.SALE_COMPLETED,
      receivedAt: T4,
      resourceType: "sale",
      resource: buildSale({
        saleId: SAMPLE_SALES.chenRenewal,
        amount: 29,
        currency: "USD",
        billingAgreementId: SAMPLE_SUBSCRIBERS.chen,
        createTime: T4,
      }),
      forwarded: true,
      attempts: ok(SAMPLE_EVENTS.saleCompleted, T4, 44),
    }),
    sampleEvent({
      id: SAMPLE_EVENTS.orderApproved,
      type: WEBHOOK_EVENTS.ORDER_APPROVED,
      receivedAt: T5,
      resourceType: "checkout-order",
      resource: buildOrder({
        id: SAMPLE_ORDERS.sharmaCaptured,
        status: "APPROVED",
        intent: "CAPTURE",
        amount: 299,
        currency: "USD",
        createTime: T5,
      }),
      forwarded: true,
      attempts: ok(SAMPLE_EVENTS.orderApproved, T5, 61),
    }),
    // A refund event carries a REFUND, not the refunded capture: its own id,
    // status COMPLETED, and the capture named by its `up` link.
    sampleEvent({
      id: SAMPLE_EVENTS.captureRefunded,
      type: WEBHOOK_EVENTS.CAPTURE_REFUNDED,
      receivedAt: T6,
      resourceType: "refund",
      resource: buildRefund({
        refundId: refundIdFor(SAMPLE_CAPTURES.parkRefunded, 0, 89),
        captureId: SAMPLE_CAPTURES.parkRefunded,
        amount: 89,
        currency: "USD",
        totalRefunded: 89,
        createTime: T6,
      }),
      forwarded: true,
      attempts: ok(SAMPLE_EVENTS.captureRefunded, T6, 29),
    }),
    sampleEvent({
      id: SAMPLE_EVENTS.subscriptionCancelled,
      type: WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED,
      receivedAt: T7,
      resourceType: "subscription",
      resource: buildSubscription({
        id: SAMPLE_SUBSCRIBERS.sharma,
        planId: SAMPLE_PLANS.starterMonthly,
        status: "CANCELLED",
        email: SAMPLE_EMAILS.sharma,
        price: { amount: 9, currency: "USD" },
        createTime: T7,
      }),
      forwarded: true,
      attempts: [
        {
          timestamp: T7,
          targetUrl: SEED_FORWARD_URL,
          status: 503,
          latencyMs: 3000,
          // The handler's own answer, not an error line: `error` is only
          // ever transport text (#1220).
          response: jsonAnswer('{"error":"Service Unavailable"}'),
        },
        {
          timestamp: daysAgo(6, 4, 59),
          targetUrl: SEED_FORWARD_URL,
          status: 200,
          latencyMs: 41,
          response: ACCEPTED,
        },
      ],
    }),
    // A failed renewal followed by the suspension it caused — together they
    // explain why the seeded obi subscriber shows as SUSPENDED.
    sampleEvent({
      id: SAMPLE_EVENTS.subscriptionPaymentFailed,
      type: WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED,
      receivedAt: T8,
      resourceType: "subscription",
      resource: buildSubscription({
        id: SAMPLE_SUBSCRIBERS.obi,
        planId: SAMPLE_PLANS.starterMonthly,
        status: "ACTIVE",
        email: SAMPLE_EMAILS.obi,
        price: { amount: 9, currency: "USD" },
        createTime: T8,
        failedPaymentsCount: 1,
      }),
      forwarded: true,
      attempts: ok(SAMPLE_EVENTS.subscriptionPaymentFailed, T8, 47),
    }),
    sampleEvent({
      id: SAMPLE_EVENTS.subscriptionSuspended,
      type: WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED,
      receivedAt: T9,
      resourceType: "subscription",
      resource: buildSubscription({
        id: SAMPLE_SUBSCRIBERS.obi,
        planId: SAMPLE_PLANS.starterMonthly,
        status: "SUSPENDED",
        email: SAMPLE_EMAILS.obi,
        price: { amount: 9, currency: "USD" },
        createTime: T9,
        failedPaymentsCount: 1,
      }),
      forwarded: true,
      attempts: ok(SAMPLE_EVENTS.subscriptionSuspended, T9, 39),
    }),
    // The authorization behind the seeded AUTHORIZED showcase order.
    sampleEvent({
      id: SAMPLE_EVENTS.authorizationCreated,
      type: WEBHOOK_EVENTS.AUTHORIZATION_CREATED,
      receivedAt: T10,
      resourceType: "authorization",
      resource: buildAuthorization({
        authorizationId: SAMPLE_AUTHORIZATIONS.authorized,
        orderId: SAMPLE_ORDERS.authorized,
        status: "CREATED",
        view: "event",
        amount: 520,
        currency: "USD",
        createTime: T10,
      }),
      forwarded: true,
      attempts: ok(SAMPLE_EVENTS.authorizationCreated, T10, 52),
    }),
    // The void behind the seeded VOIDED order (wrightVoided).
    sampleEvent({
      id: SAMPLE_EVENTS.authorizationVoided,
      type: WEBHOOK_EVENTS.AUTHORIZATION_VOIDED,
      receivedAt: T13,
      resourceType: "authorization",
      resource: buildAuthorization({
        authorizationId: SAMPLE_AUTHORIZATIONS.wrightVoided,
        orderId: SAMPLE_ORDERS.wrightVoided,
        status: "VOIDED",
        view: "event",
        amount: 49.99,
        currency: "USD",
        createTime: T13,
      }),
      forwarded: true,
      attempts: ok(SAMPLE_EVENTS.authorizationVoided, T13, 33),
    }),
    // The dispute events behind the seeded dispute rows.
    sampleEvent({
      id: SAMPLE_EVENTS.disputeCreated,
      type: WEBHOOK_EVENTS.DISPUTE_CREATED,
      receivedAt: T11,
      resourceType: "dispute",
      resource: buildDispute({
        id: SAMPLE_DISPUTES.needsResponse,
        transactionId: SAMPLE_CAPTURES.chenCaptured,
        reason: "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
        status: "WAITING_FOR_SELLER_RESPONSE",
        lifeCycleStage: "INQUIRY",
        amount: 149.99,
        currency: "USD",
        customer: SAMPLE_EMAILS.chen,
        createTime: T11,
      }),
      forwarded: true,
      attempts: ok(SAMPLE_EVENTS.disputeCreated, T11, 58),
    }),
    sampleEvent({
      id: SAMPLE_EVENTS.disputeResolved,
      type: WEBHOOK_EVENTS.DISPUTE_RESOLVED,
      receivedAt: T12,
      resourceType: "dispute",
      resource: buildDispute({
        id: SAMPLE_DISPUTES.buyerWon,
        transactionId: SAMPLE_CAPTURES.parkRefunded,
        reason: "MERCHANDISE_OR_SERVICE_NOT_AS_DESCRIBED",
        status: "RESOLVED",
        lifeCycleStage: "CHARGEBACK",
        outcome: "RESOLVED_BUYER_FAVOUR",
        amount: 89,
        currency: "USD",
        customer: SAMPLE_EMAILS.park,
        createTime: T12,
      }),
      forwarded: true,
      attempts: ok(SAMPLE_EVENTS.disputeResolved, T12, 44),
    }),
  ];
}

/**
 * The same catalog in the UI's WebhookEvent shape — the static pre-sync
 * fallback. Derived, never hand-maintained, so it can't drift from the rows
 * the seeder writes.
 */
export function sampleWebhookEvents(): WebhookEvent[] {
  return sampleReceivedEvents().map(toWebhookEvent);
}
