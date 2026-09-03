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

function ok(
  id: string,
  t: string,
  latencyMs: number,
): ReceivedEvent["attempts"] {
  return [
    { timestamp: t, targetUrl: SEED_FORWARD_URL, status: 200, latencyMs },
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
      summary: `${opts.type} — mock event from PayPal Studio`,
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
    // Signed above with Studio's offline key over this exact body — so the
    // feed reports what these are rather than calling them "unverified".
    verification: "studio-signed",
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

/** A complete, realistic set of received events covering every common type. */
export const SAMPLE_RECEIVED_EVENTS: ReceivedEvent[] = [
  sampleEvent({
    id: "MOCK-RCV-001",
    type: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
    receivedAt: T1,
    resourceType: "capture",
    resource: buildCapture({
      captureId: "CAP-8F3K2P",
      orderId: "ORD-8F3K2P",
      status: "COMPLETED",
      amount: 149.99,
      currency: "USD",
      createTime: T1,
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-001", T1, 38),
  }),
  sampleEvent({
    id: "MOCK-RCV-002",
    type: WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
    receivedAt: T2,
    resourceType: "subscription",
    resource: buildSubscription({
      id: "I-BW452GLLEP1G",
      planId: "P-7K23456789",
      status: "ACTIVE",
      email: "sarah.chen@email.com",
      amount: 29,
      currency: "USD",
      createTime: T2,
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-002", T2, 55),
  }),
  sampleEvent({
    id: "MOCK-RCV-003",
    type: WEBHOOK_EVENTS.CAPTURE_DENIED,
    receivedAt: T3,
    resourceType: "capture",
    resource: buildCapture({
      captureId: "CAP-2M9X7Q",
      orderId: "ORD-2M9X7Q",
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
        error: "Internal Server Error",
      },
    ],
  }),
  // Subscription payments arrive as PAYMENT.SALE.COMPLETED (a v1 sale) with
  // the subscription id in billing_agreement_id — there is no
  // BILLING.SUBSCRIPTION.PAYMENT.COMPLETED event in PayPal's catalogue.
  sampleEvent({
    id: "MOCK-RCV-004",
    type: WEBHOOK_EVENTS.SALE_COMPLETED,
    receivedAt: T4,
    resourceType: "sale",
    resource: buildSale({
      saleId: "SALE-BW452GLLEP1G",
      amount: 29,
      currency: "USD",
      billingAgreementId: "I-BW452GLLEP1G",
      createTime: T4,
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-004", T4, 44),
  }),
  sampleEvent({
    id: "MOCK-RCV-005",
    type: WEBHOOK_EVENTS.ORDER_APPROVED,
    receivedAt: T5,
    resourceType: "checkout-order",
    resource: buildOrder({
      id: "ORD-6L4N1R",
      status: "APPROVED",
      intent: "CAPTURE",
      amount: 299,
      currency: "USD",
      createTime: T5,
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-005", T5, 61),
  }),
  // A refund event carries a REFUND, not the refunded capture: its own id,
  // status COMPLETED, and the capture named by its `up` link.
  sampleEvent({
    id: "MOCK-RCV-006",
    type: WEBHOOK_EVENTS.CAPTURE_REFUNDED,
    receivedAt: T6,
    resourceType: "refund",
    resource: buildRefund({
      refundId: refundIdFor("ORD-5V2N8Y", 0, 89),
      captureId: "CAP-5V2N8Y",
      amount: 89,
      currency: "USD",
      totalRefunded: 89,
      createTime: T6,
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-006", T6, 29),
  }),
  sampleEvent({
    id: "MOCK-RCV-007",
    type: WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED,
    receivedAt: T7,
    resourceType: "subscription",
    resource: buildSubscription({
      id: "I-PA2G8N7KQ4RT",
      planId: "P-3M89123456",
      status: "CANCELLED",
      email: "priya.sharma@email.com",
      amount: 9,
      currency: "USD",
      createTime: T7,
    }),
    forwarded: true,
    attempts: [
      {
        timestamp: T7,
        targetUrl: SEED_FORWARD_URL,
        status: 503,
        latencyMs: 3000,
        error: "Service Unavailable",
      },
      {
        timestamp: daysAgo(6, 4, 59),
        targetUrl: SEED_FORWARD_URL,
        status: 200,
        latencyMs: 41,
      },
    ],
  }),
  // A failed renewal followed by the suspension it caused — together they
  // explain why seeded subscriber I-KX8Y7MMAJL0W shows as SUSPENDED.
  sampleEvent({
    id: "MOCK-RCV-008",
    type: WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED,
    receivedAt: T8,
    resourceType: "subscription",
    resource: buildSubscription({
      id: "I-KX8Y7MMAJL0W",
      planId: "P-3M89123456",
      status: "ACTIVE",
      email: "marcus.obi@email.com",
      amount: 9,
      currency: "USD",
      createTime: T8,
      failedPaymentsCount: 1,
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-008", T8, 47),
  }),
  sampleEvent({
    id: "MOCK-RCV-009",
    type: WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED,
    receivedAt: T9,
    resourceType: "subscription",
    resource: buildSubscription({
      id: "I-KX8Y7MMAJL0W",
      planId: "P-3M89123456",
      status: "SUSPENDED",
      email: "marcus.obi@email.com",
      amount: 9,
      currency: "USD",
      createTime: T9,
      failedPaymentsCount: 1,
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-009", T9, 39),
  }),
  // The authorization behind the seeded AUTHORIZED showcase order.
  sampleEvent({
    id: "MOCK-RCV-010",
    type: WEBHOOK_EVENTS.AUTHORIZATION_CREATED,
    receivedAt: T10,
    resourceType: "authorization",
    resource: buildAuthorization({
      authorizationId: "AUTH-AUTHZ1",
      orderId: "ORD-AUTHZ1",
      status: "CREATED",
      amount: 520,
      currency: "USD",
      createTime: T10,
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-010", T10, 52),
  }),
  // The void behind the seeded VOIDED order ORD-4P7H5T.
  sampleEvent({
    id: "MOCK-RCV-013",
    type: WEBHOOK_EVENTS.AUTHORIZATION_VOIDED,
    receivedAt: T13,
    resourceType: "authorization",
    resource: buildAuthorization({
      authorizationId: "AUTH-4P7H5T",
      orderId: "ORD-4P7H5T",
      status: "VOIDED",
      amount: 49.99,
      currency: "USD",
      createTime: T13,
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-013", T13, 33),
  }),
  // The dispute events behind the seeded dispute rows.
  sampleEvent({
    id: "MOCK-RCV-011",
    type: WEBHOOK_EVENTS.DISPUTE_CREATED,
    receivedAt: T11,
    resourceType: "dispute",
    resource: buildDispute({
      id: "PP-D-SAMPLE-01",
      transactionId: "CAP-8F3K2P",
      reason: "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
      status: "WAITING_FOR_SELLER_RESPONSE",
      lifeCycleStage: "INQUIRY",
      amount: 149.99,
      currency: "USD",
      customer: "sarah.chen@email.com",
      createTime: T11,
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-011", T11, 58),
  }),
  sampleEvent({
    id: "MOCK-RCV-012",
    type: WEBHOOK_EVENTS.DISPUTE_RESOLVED,
    receivedAt: T12,
    resourceType: "dispute",
    resource: buildDispute({
      id: "PP-D-SAMPLE-02",
      transactionId: "CAP-5V2N8Y",
      reason: "MERCHANDISE_OR_SERVICE_NOT_AS_DESCRIBED",
      status: "RESOLVED",
      lifeCycleStage: "CHARGEBACK",
      outcome: "RESOLVED_BUYER_FAVOUR",
      amount: 89,
      currency: "USD",
      customer: "james.park@email.com",
      createTime: T12,
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-012", T12, 44),
  }),
];

/**
 * The same catalog in the UI's WebhookEvent shape — the static pre-sync
 * fallback. Derived, never hand-maintained, so it can't drift from the rows
 * the seeder writes.
 */
export const sampleWebhookEvents: WebhookEvent[] =
  SAMPLE_RECEIVED_EVENTS.map(toWebhookEvent);
