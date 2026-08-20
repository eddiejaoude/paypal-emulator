/**
 * The sample webhook-event catalog — single source of truth for both:
 *   • the offline seeder (lib/emulator/seed.ts writes these into the store)
 *   • the static pre-sync fallback (lib/mock.ts derives WebhookEvent shapes)
 *
 * Timestamps are relative to "now" so the samples never look stale, and the
 * ids/resources reference the seeded sample orders and subscribers so handler
 * lookups resolve against real rows.
 */

import type { ReceivedEvent } from "@/lib/webhook-store";
import { toWebhookEvent } from "@/lib/event-mapping";
import { signWebhookDelivery } from "@/lib/emulator/signature";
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
 * Assemble a seeded event: the rawBody is stringified once and the headers
 * are signed over that exact string, so replaying a seeded delivery verifies
 * SUCCESS against the emulator like any live delivery would.
 */
function sampleEvent(opts: {
  id: string;
  type: string;
  receivedAt: string;
  payload: Record<string, unknown>;
  forwarded: boolean;
  attempts: ReceivedEvent["attempts"];
}): ReceivedEvent {
  const rawBody = JSON.stringify(opts.payload);
  return {
    id: opts.id,
    type: opts.type,
    receivedAt: opts.receivedAt,
    headers: seedHeaders(opts.id, opts.receivedAt, rawBody),
    rawBody,
    forwarded: opts.forwarded,
    attempts: opts.attempts,
  };
}

const T1 = daysAgo(0, 2);
const T2 = daysAgo(1, 3);
const T3 = daysAgo(2, 1);
const T4 = daysAgo(3, 4);
const T5 = daysAgo(4, 2);
const T6 = daysAgo(5, 1);
const T7 = daysAgo(6, 5);

/** A complete, realistic set of received events covering every common type. */
export const SAMPLE_RECEIVED_EVENTS: ReceivedEvent[] = [
  sampleEvent({
    id: "MOCK-RCV-001",
    type: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
    receivedAt: T1,
    payload: {
      id: "MOCK-RCV-001",
      event_type: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      resource_type: "capture",
      resource: {
        id: "CAP-8F3K2P",
        status: "COMPLETED",
        amount: { value: "149.99", currency_code: "USD" },
        supplementary_data: { related_ids: { order_id: "ORD-8F3K2P" } },
        final_capture: true,
        seller_receivable_breakdown: {
          gross_amount: { value: "149.99", currency_code: "USD" },
          paypal_fee: { value: "4.65", currency_code: "USD" },
          net_amount: { value: "145.34", currency_code: "USD" },
        },
      },
    },
    forwarded: true,
    attempts: ok("MOCK-RCV-001", T1, 38),
  }),
  sampleEvent({
    id: "MOCK-RCV-002",
    type: WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
    receivedAt: T2,
    payload: {
      id: "MOCK-RCV-002",
      event_type: WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      resource_type: "subscription",
      resource: {
        id: "I-BW452GLLEP1G",
        status: "ACTIVE",
        plan_id: "P-7K23456789",
        subscriber: { email_address: "sarah.chen@email.com" },
      },
    },
    forwarded: true,
    attempts: ok("MOCK-RCV-002", T2, 55),
  }),
  sampleEvent({
    id: "MOCK-RCV-003",
    type: WEBHOOK_EVENTS.CAPTURE_DENIED,
    receivedAt: T3,
    payload: {
      id: "MOCK-RCV-003",
      event_type: WEBHOOK_EVENTS.CAPTURE_DENIED,
      resource_type: "capture",
      resource: {
        id: "CAP-2M9X7Q",
        status: "DECLINED",
        amount: { value: "79.00", currency_code: "USD" },
        supplementary_data: { related_ids: { order_id: "ORD-2M9X7Q" } },
      },
    },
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
    payload: {
      id: "MOCK-RCV-004",
      event_type: WEBHOOK_EVENTS.SALE_COMPLETED,
      resource_type: "sale",
      resource: {
        id: "SALE-BW452GLLEP1G",
        state: "completed",
        amount: { total: "29.00", currency: "USD" },
        billing_agreement_id: "I-BW452GLLEP1G",
        payment_mode: "INSTANT_TRANSFER",
      },
    },
    forwarded: true,
    attempts: ok("MOCK-RCV-004", T4, 44),
  }),
  sampleEvent({
    id: "MOCK-RCV-005",
    type: WEBHOOK_EVENTS.ORDER_APPROVED,
    receivedAt: T5,
    payload: {
      id: "MOCK-RCV-005",
      event_type: WEBHOOK_EVENTS.ORDER_APPROVED,
      resource_type: "checkout-order",
      resource: {
        id: "ORD-6L4N1R",
        status: "APPROVED",
        purchase_units: [{ amount: { value: "299.00", currency_code: "USD" } }],
      },
    },
    forwarded: true,
    attempts: ok("MOCK-RCV-005", T5, 61),
  }),
  sampleEvent({
    id: "MOCK-RCV-006",
    type: WEBHOOK_EVENTS.CAPTURE_REFUNDED,
    receivedAt: T6,
    payload: {
      id: "MOCK-RCV-006",
      event_type: WEBHOOK_EVENTS.CAPTURE_REFUNDED,
      resource_type: "capture",
      resource: {
        id: "CAP-5V2N8Y",
        status: "REFUNDED",
        amount: { value: "89.00", currency_code: "USD" },
        supplementary_data: { related_ids: { order_id: "ORD-5V2N8Y" } },
      },
    },
    forwarded: true,
    attempts: ok("MOCK-RCV-006", T6, 29),
  }),
  sampleEvent({
    id: "MOCK-RCV-007",
    type: WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED,
    receivedAt: T7,
    payload: {
      id: "MOCK-RCV-007",
      event_type: WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED,
      resource_type: "subscription",
      resource: {
        id: "I-PA2G8N7KQ4RT",
        status: "CANCELLED",
        plan_id: "P-3M89123456",
      },
    },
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
];

/**
 * The same catalog in the UI's WebhookEvent shape — the static pre-sync
 * fallback. Derived, never hand-maintained, so it can't drift from the rows
 * the seeder writes.
 */
export const sampleWebhookEvents: WebhookEvent[] =
  SAMPLE_RECEIVED_EVENTS.map(toWebhookEvent);
