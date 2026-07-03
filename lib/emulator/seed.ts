/**
 * Offline seed — loads Studio's sample dataset into SQLite so the whole product
 * works with zero credentials.
 *
 * In offline mode the dashboard reads from the same synced_* tables it uses for
 * real data, and the emulator writes new orders/subscribers into those tables.
 * That means a developer cloning the repo sees a fully populated dashboard and
 * can immediately build against the emulator, watching their own activity land
 * next to the seeded sample data.
 *
 * Re-runs automatically whenever the transactions table is empty (e.g. after a
 * data reset), so offline mode is always self-healing.
 */

import {
  mockOrders,
  mockPlans,
  mockSubscribers,
  mockWebhookEndpoints,
} from "@/lib/mock";
import {
  replaceTransactions,
  replacePlans,
  replaceWebhookEndpoints,
  upsertSubscriber,
  setSyncMeta,
  setDataSource,
  getSyncedTransactions,
  addSyncRun,
} from "@/lib/sync-store";
import {
  addEvent,
  clearAllEvents,
  type ReceivedEvent,
} from "@/lib/webhook-store";
import { eventBus, REFRESH_UI } from "@/lib/event-bus";
import { isOffline } from "@/lib/env";

// ─── Sample received webhook events ─────────────────────────────────────────────
//
// Seeded into the event feed so the Webhooks page is populated on first run.
// The MOCK-RCV- prefix marks them as samples (see lib/webhook-store).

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
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: daysAgo(0, 2),
    headers: seedHeaders("MOCK-RCV-001", daysAgo(0, 2)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-001",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: {
        id: "CAP-8F3K2P",
        status: "COMPLETED",
        amount: { value: "149.99", currency_code: "USD" },
        supplementary_data: { related_ids: { order_id: "ORD-8F3K2P" } },
      },
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-001", daysAgo(0, 2), 38),
  },
  {
    id: "MOCK-RCV-002",
    type: "BILLING.SUBSCRIPTION.ACTIVATED",
    receivedAt: daysAgo(1, 3),
    headers: seedHeaders("MOCK-RCV-002", daysAgo(1, 3)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-002",
      event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
      resource: {
        id: "I-BW452GLLEP1G",
        status: "ACTIVE",
        plan_id: "P-7K23456789",
      },
    }),
    forwarded: true,
    attempts: ok("MOCK-RCV-002", daysAgo(1, 3), 55),
  },
  {
    id: "MOCK-RCV-003",
    type: "PAYMENT.CAPTURE.DENIED",
    receivedAt: daysAgo(2, 1),
    headers: seedHeaders("MOCK-RCV-003", daysAgo(2, 1)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-003",
      event_type: "PAYMENT.CAPTURE.DENIED",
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
    type: "PAYMENT.SALE.COMPLETED",
    receivedAt: daysAgo(3, 4),
    headers: seedHeaders("MOCK-RCV-004", daysAgo(3, 4)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-004",
      event_type: "PAYMENT.SALE.COMPLETED",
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
    type: "CHECKOUT.ORDER.APPROVED",
    receivedAt: daysAgo(4, 2),
    headers: seedHeaders("MOCK-RCV-005", daysAgo(4, 2)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-005",
      event_type: "CHECKOUT.ORDER.APPROVED",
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
    type: "PAYMENT.CAPTURE.REFUNDED",
    receivedAt: daysAgo(5, 1),
    headers: seedHeaders("MOCK-RCV-006", daysAgo(5, 1)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-006",
      event_type: "PAYMENT.CAPTURE.REFUNDED",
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
    type: "BILLING.SUBSCRIPTION.CANCELLED",
    receivedAt: daysAgo(6, 5),
    headers: seedHeaders("MOCK-RCV-007", daysAgo(6, 5)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-007",
      event_type: "BILLING.SUBSCRIPTION.CANCELLED",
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

// ─── Seeding ─────────────────────────────────────────────────────────────────

/**
 * Populate every table with the sample dataset and mark each data type as
 * synced so the dashboard reads from the tables (not the static fallback),
 * letting emulator-created records appear alongside the samples.
 */
export async function seedOfflineData(): Promise<void> {
  const startedAt = new Date().toISOString();

  await replaceTransactions(mockOrders);
  await setSyncMeta("transactions", mockOrders.length);

  await replacePlans(mockPlans);
  await setSyncMeta("plans", mockPlans.length);

  await replaceWebhookEndpoints(mockWebhookEndpoints);
  await setSyncMeta("webhook_endpoints", mockWebhookEndpoints.length);

  for (const sub of mockSubscribers) {
    await upsertSubscriber(sub);
  }

  await clearAllEvents();
  for (const event of SAMPLE_RECEIVED_EVENTS) {
    await addEvent(event).catch(() => undefined);
  }
  await setSyncMeta("webhook_events", SAMPLE_RECEIVED_EVENTS.length);

  await addSyncRun({
    id: `seed-${Date.now()}`,
    startedAt,
    finishedAt: new Date().toISOString(),
    success: true,
    error: null,
    counts: {
      transactions: mockOrders.length,
      plans: mockPlans.length,
      webhook_endpoints: mockWebhookEndpoints.length,
      webhook_events: SAMPLE_RECEIVED_EVENTS.length,
    },
    kind: "mock_load",
  }).catch(() => undefined);

  // Mark the store as holding sample data. Without this, a developer who
  // played offline and then added credentials would see the seeded rows
  // presented as freshly-synced real data (seeding stamps sync_meta), and the
  // first real sync couldn't tell it needs to purge the sample subscribers
  // and events. "mock" keeps Studio in offline mode — with the explicit
  // "Sync real data" CTA — until the developer pulls their live data.
  await setDataSource("mock");

  eventBus.emit(REFRESH_UI);
}

/**
 * Seed the sample dataset if we're offline and the store is empty.
 * Cheap to call on every dashboard load and on the first emulator request.
 */
export async function ensureOfflineSeed(): Promise<void> {
  if (!(await isOffline())) return;
  const existing = await getSyncedTransactions().catch(() => []);
  if (existing.length === 0) {
    await seedOfflineData();
  }
}
