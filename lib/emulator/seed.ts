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
 * Re-runs automatically whenever the payments table is empty (e.g. after a
 * data reset), so offline mode is always self-healing. Re-seeding refreshes
 * the SAMPLE rows only — received webhook events and genuinely-recorded API
 * requests survive it.
 */

import {
  mockPayments,
  mockPlans,
  mockSubscribers,
  mockWebhookEndpoints,
} from "@/lib/mock";
import {
  replacePayments,
  replacePlans,
  replaceWebhookEndpoints,
  upsertSubscriber,
  setSyncMeta,
  setDataSource,
  hasAnyPayments,
  addSyncRun,
} from "@/lib/sync-store";
import { addEvent, clearSampleEvents } from "@/lib/webhook-store";
import { addApiLog, clearSampleApiLogs } from "@/lib/api-log-store";
import { clearDisputes, insertDispute } from "@/lib/dispute-store";
import { SAMPLE_RECEIVED_EVENTS } from "@/lib/sample-events";
import { buildSampleApiLogs } from "@/lib/sample-requests";
import { eventBus, REFRESH_UI } from "@/lib/event-bus";
import { isOffline } from "@/lib/env";

// ─── Seeding ─────────────────────────────────────────────────────────────────

/**
 * Populate every table with the sample dataset and mark each data type as
 * synced so the dashboard reads from the tables (not the static fallback),
 * letting emulator-created records appear alongside the samples.
 */
export async function seedOfflineData(): Promise<void> {
  const startedAt = new Date().toISOString();

  await replacePayments(mockPayments);
  await setSyncMeta("transactions", mockPayments.length);

  await replacePlans(mockPlans);
  await setSyncMeta("plans", mockPlans.length);

  await replaceWebhookEndpoints(mockWebhookEndpoints);
  await setSyncMeta("webhook_endpoints", mockWebhookEndpoints.length);

  for (const sub of mockSubscribers) {
    await upsertSubscriber(sub);
  }

  // Only the previous SAMPLES are cleared — deliveries Studio actually
  // received stay. This runs on every offline "Reload samples", and the event
  // feed is the record of what arrived: wiping it would throw away tunnel and
  // poll deliveries PayPal can never re-send, the fixtures developers pull
  // from them, and the handler-coverage evidence built on them.
  await clearSampleEvents();
  for (const event of SAMPLE_RECEIVED_EVENTS) {
    await addEvent(event).catch(() => undefined);
  }
  await setSyncMeta("webhook_events", SAMPLE_RECEIVED_EVENTS.length);

  // Sample recorded requests, so the API Requests page (and its inline
  // error explainer) demonstrates itself. Only the previous SAMPLES are
  // cleared first — requests the developer's app genuinely recorded stay.
  await clearSampleApiLogs();
  for (const log of buildSampleApiLogs()) {
    await addApiLog(log).catch(() => undefined);
  }

  // Sample disputes: one awaiting a response against the captured sample
  // order, and one resolved in the buyer's favour — which is WHY the seeded
  // ORD-5V2N8Y shows as REFUNDED.
  await clearDisputes();
  const dayMs = 86_400_000;
  await insertDispute({
    id: "PP-D-SAMPLE-01",
    transactionId: "CAP-8F3K2P",
    orderId: "ORD-8F3K2P",
    reason: "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
    status: "WAITING_FOR_SELLER_RESPONSE",
    lifeCycleStage: "INQUIRY",
    amount: 149.99,
    currency: "USD",
    customer: "sarah.chen@email.com",
    createdAt: new Date(Date.now() - dayMs).toISOString(),
    updatedAt: new Date(Date.now() - dayMs).toISOString(),
  });
  await insertDispute({
    id: "PP-D-SAMPLE-02",
    transactionId: "CAP-5V2N8Y",
    orderId: "ORD-5V2N8Y",
    reason: "MERCHANDISE_OR_SERVICE_NOT_AS_DESCRIBED",
    status: "RESOLVED",
    lifeCycleStage: "CHARGEBACK",
    outcome: "RESOLVED_BUYER_FAVOUR",
    amount: 89.0,
    currency: "USD",
    // james.park owns ORD-5V2N8Y — the buyer must match the disputed order
    customer: "james.park@email.com",
    createdAt: new Date(Date.now() - 6 * dayMs).toISOString(),
    updatedAt: new Date(Date.now() - 5 * dayMs).toISOString(),
  });
  // A dispute the seller won — the payment stays captured, so all three
  // resolution chips (needs response / buyer won / seller won) are visible.
  await insertDispute({
    id: "PP-D-SAMPLE-03",
    transactionId: "CAP-1B4D6M",
    orderId: "ORD-1B4D6M",
    reason: "INCORRECT_AMOUNT",
    status: "RESOLVED",
    lifeCycleStage: "CHARGEBACK",
    outcome: "RESOLVED_SELLER_FAVOUR",
    amount: 59.0,
    currency: "USD",
    customer: "luca.bianchi@email.com",
    createdAt: new Date(Date.now() - 4 * dayMs).toISOString(),
    updatedAt: new Date(Date.now() - 3 * dayMs).toISOString(),
  });

  await addSyncRun({
    id: `seed-${Date.now()}`,
    startedAt,
    finishedAt: new Date().toISOString(),
    success: true,
    error: null,
    counts: {
      transactions: mockPayments.length,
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
  // Emptiness probe, not a table load — this runs on every emulator request.
  if (!(await hasAnyPayments().catch(() => true))) {
    await seedOfflineData();
  }
}
