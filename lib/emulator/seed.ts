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
 *
 * A store that is NOT empty gets the cheaper treatment: the sample rows are
 * re-based onto "now" if they have gone stale (lib/sample-freshness.ts), so a
 * week-old offline.db stops presenting its showcase as week-old history
 * without discarding anything the developer built next to it.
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
  upsertSubscribers,
  setSyncMeta,
  setDataSource,
  hasAnyPayments,
  addSyncRun,
} from "@/lib/sync-store";
import { addEvents, clearSampleEvents } from "@/lib/webhook-store";
import { addApiLogs, clearSampleApiLogs } from "@/lib/api-log-store";
import { clearDisputes, insertDispute } from "@/lib/dispute-store";
import { refreshSampleTimestamps } from "@/lib/sample-freshness";
import {
  SAMPLE_CAPTURES,
  SAMPLE_DISPUTES,
  SAMPLE_EMAILS,
  SAMPLE_ORDERS,
} from "@/lib/sample-ids";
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

  await upsertSubscribers(mockSubscribers);

  // Only the previous SAMPLES are cleared — deliveries Studio actually
  // received stay. This runs on every offline "Reload samples", and the event
  // feed is the record of what arrived: wiping it would throw away tunnel and
  // poll deliveries PayPal can never re-send, the fixtures developers pull
  // from them, and the handler-coverage evidence built on them.
  await clearSampleEvents();
  await addEvents(SAMPLE_RECEIVED_EVENTS);
  await setSyncMeta("webhook_events", SAMPLE_RECEIVED_EVENTS.length);

  // Sample recorded requests, so the API Requests page (and its inline
  // error explainer) demonstrates itself. Only the previous SAMPLES are
  // cleared first — requests the developer's app genuinely recorded stay.
  await clearSampleApiLogs();
  await addApiLogs(buildSampleApiLogs());

  // Sample disputes: one awaiting a response against the captured sample
  // order, and one resolved in the buyer's favour — which is WHY the seeded
  // parkRefunded order shows as REFUNDED.
  await clearDisputes();
  const dayMs = 86_400_000;
  await insertDispute({
    id: SAMPLE_DISPUTES.needsResponse,
    transactionId: SAMPLE_CAPTURES.chenCaptured,
    orderId: SAMPLE_ORDERS.chenCaptured,
    reason: "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
    status: "WAITING_FOR_SELLER_RESPONSE",
    lifeCycleStage: "INQUIRY",
    amount: 149.99,
    currency: "USD",
    customer: SAMPLE_EMAILS.chen,
    createdAt: new Date(Date.now() - dayMs).toISOString(),
    updatedAt: new Date(Date.now() - dayMs).toISOString(),
  });
  await insertDispute({
    id: SAMPLE_DISPUTES.buyerWon,
    transactionId: SAMPLE_CAPTURES.parkRefunded,
    orderId: SAMPLE_ORDERS.parkRefunded,
    reason: "MERCHANDISE_OR_SERVICE_NOT_AS_DESCRIBED",
    status: "RESOLVED",
    lifeCycleStage: "CHARGEBACK",
    outcome: "RESOLVED_BUYER_FAVOUR",
    amount: 89.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.park,
    createdAt: new Date(Date.now() - 6 * dayMs).toISOString(),
    updatedAt: new Date(Date.now() - 5 * dayMs).toISOString(),
  });
  // A dispute the seller won — the payment stays captured, so all three
  // resolution chips (needs response / buyer won / seller won) are visible.
  await insertDispute({
    id: SAMPLE_DISPUTES.sellerWon,
    transactionId: SAMPLE_CAPTURES.bianchiCaptured,
    orderId: SAMPLE_ORDERS.bianchiCaptured,
    reason: "INCORRECT_AMOUNT",
    status: "RESOLVED",
    lifeCycleStage: "CHARGEBACK",
    outcome: "RESOLVED_SELLER_FAVOUR",
    amount: 59.0,
    currency: "USD",
    customer: SAMPLE_EMAILS.bianchi,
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
 * The freshness re-base runs ONCE per process, memoized like the database
 * open itself (lib/db.ts): samples can only go stale while Studio is DOWN, so
 * re-probing on every emulator request would pay a query for an answer that
 * cannot change while the process lives.
 */
let sampleFreshness: Promise<void> | null = null;

/**
 * Seed the sample dataset if we're offline and the store is empty — and if it
 * is NOT empty, re-base the sample rows a previous boot left behind onto
 * "now" (#104). Cheap to call on every dashboard load and on the first
 * emulator request.
 */
export async function ensureOfflineSeed(): Promise<void> {
  if (!(await isOffline())) return;
  // Emptiness probe, not a table load — this runs on every emulator request.
  if (!(await hasAnyPayments().catch(() => true))) {
    await seedOfflineData();
    // Rows written seconds ago; nothing to re-base, now or later this process.
    sampleFreshness ??= Promise.resolve();
    return;
  }
  sampleFreshness ??= refreshStaleSamples();
  await sampleFreshness;
}

/**
 * Re-date the seeded samples if they have gone stale, before the caller reads
 * them — so the first render of the process already shows the shifted rows
 * and no UI refresh has to be broadcast for them.
 *
 * A failure here is swallowed for the same reason the sync-run record above
 * is: this is presentation bookkeeping over data that is already usable, and
 * a dashboard that refuses to load because it could not re-date a fixture
 * would be the worse bug.
 */
async function refreshStaleSamples(): Promise<void> {
  await refreshSampleTimestamps().catch(() => 0);
}
