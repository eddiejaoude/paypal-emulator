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
import { WEBHOOK_EVENTS } from "@/types";
import type { WebhookEvent } from "@/types";

const SEED_FORWARD_URL = "http://localhost:3000/api/webhooks/paypal";

function daysAgo(d: number, h = 0, m = 0): string {
  return new Date(
    Date.now() - (d * 86_400 + h * 3_600 + m * 60) * 1000,
  ).toISOString();
}

function seedHeaders(id: string, t: string): Record<string, string> {
  return {
    "content-type": "application/json",
    "paypal-transmission-id": id,
    "paypal-auth-algo": "SHA256withRSA",
    "paypal-cert-url":
      "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42",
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

/** A complete, realistic set of received events covering every common type. */
export const SAMPLE_RECEIVED_EVENTS: ReceivedEvent[] = [
  {
    id: "MOCK-RCV-001",
    type: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
    receivedAt: daysAgo(0, 2),
    headers: seedHeaders("MOCK-RCV-001", daysAgo(0, 2)),
    rawBody: JSON.stringify({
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
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-001", daysAgo(0, 2), 38),
  },
  {
    id: "MOCK-RCV-002",
    type: WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
    receivedAt: daysAgo(1, 3),
    headers: seedHeaders("MOCK-RCV-002", daysAgo(1, 3)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-002",
      event_type: WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      resource_type: "subscription",
      resource: {
        id: "I-BW452GLLEP1G",
        status: "ACTIVE",
        plan_id: "P-7K23456789",
        subscriber: { email_address: "sarah.chen@email.com" },
      },
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-002", daysAgo(1, 3), 55),
  },
  {
    id: "MOCK-RCV-003",
    type: WEBHOOK_EVENTS.CAPTURE_DENIED,
    receivedAt: daysAgo(2, 1),
    headers: seedHeaders("MOCK-RCV-003", daysAgo(2, 1)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-003",
      event_type: WEBHOOK_EVENTS.CAPTURE_DENIED,
      resource_type: "capture",
      resource: {
        id: "CAP-2M9X7Q",
        status: "DECLINED",
        amount: { value: "79.00", currency_code: "USD" },
        supplementary_data: { related_ids: { order_id: "ORD-2M9X7Q" } },
      },
    }),
    forwarded: false,
    attempts: [
      {
        timestamp: daysAgo(2, 1),
        targetUrl: SEED_FORWARD_URL,
        status: 500,
        latencyMs: 120,
        error: "Internal Server Error",
      },
    ],
  },
  // Subscription payments arrive as PAYMENT.SALE.COMPLETED (a v1 sale) with
  // the subscription id in billing_agreement_id — there is no
  // BILLING.SUBSCRIPTION.PAYMENT.COMPLETED event in PayPal's catalogue.
  {
    id: "MOCK-RCV-004",
    type: WEBHOOK_EVENTS.SALE_COMPLETED,
    receivedAt: daysAgo(3, 4),
    headers: seedHeaders("MOCK-RCV-004", daysAgo(3, 4)),
    rawBody: JSON.stringify({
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
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-004", daysAgo(3, 4), 44),
  },
  {
    id: "MOCK-RCV-005",
    type: WEBHOOK_EVENTS.ORDER_APPROVED,
    receivedAt: daysAgo(4, 2),
    headers: seedHeaders("MOCK-RCV-005", daysAgo(4, 2)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-005",
      event_type: WEBHOOK_EVENTS.ORDER_APPROVED,
      resource_type: "checkout-order",
      resource: {
        id: "ORD-6L4N1R",
        status: "APPROVED",
        purchase_units: [{ amount: { value: "299.00", currency_code: "USD" } }],
      },
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-005", daysAgo(4, 2), 61),
  },
  {
    id: "MOCK-RCV-006",
    type: WEBHOOK_EVENTS.CAPTURE_REFUNDED,
    receivedAt: daysAgo(5, 1),
    headers: seedHeaders("MOCK-RCV-006", daysAgo(5, 1)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-006",
      event_type: WEBHOOK_EVENTS.CAPTURE_REFUNDED,
      resource_type: "capture",
      resource: {
        id: "CAP-5V2N8Y",
        status: "REFUNDED",
        amount: { value: "89.00", currency_code: "USD" },
        supplementary_data: { related_ids: { order_id: "ORD-5V2N8Y" } },
      },
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-006", daysAgo(5, 1), 29),
  },
  {
    id: "MOCK-RCV-007",
    type: WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED,
    receivedAt: daysAgo(6, 5),
    headers: seedHeaders("MOCK-RCV-007", daysAgo(6, 5)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-007",
      event_type: WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED,
      resource_type: "subscription",
      resource: {
        id: "I-PA2G8N7KQ4RT",
        status: "CANCELLED",
        plan_id: "P-3M89123456",
      },
    }),
    forwarded: true,
    attempts: [
      {
        timestamp: daysAgo(6, 5),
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
  },
];

/**
 * The same catalog in the UI's WebhookEvent shape — the static pre-sync
 * fallback. Derived, never hand-maintained, so it can't drift from the rows
 * the seeder writes.
 */
export const sampleWebhookEvents: WebhookEvent[] =
  SAMPLE_RECEIVED_EVENTS.map(toWebhookEvent);
