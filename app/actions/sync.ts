"use server";

/**
 * Sync Server Actions — pull live PayPal data into Studio's local SQLite store.
 *
 * Called directly from client components (Next.js 14+ Server Actions).
 * revalidatePath() ensures server components re-render with fresh data after sync.
 *
 * Data flow:
 *   SyncIndicator button → syncAll() → PayPal API → SQLite
 *   lib/paypal.ts functions → check SQLite first → fall back to mock if empty
 */

import { revalidatePath } from "next/cache";
import { eventBus, REFRESH_UI } from "@/lib/event-bus";
import {
  addEvent,
  clearAllEvents,
  clearMockEvents,
  type ReceivedEvent,
} from "@/lib/webhook-store";
import {
  getPayPalToken,
  fetchPayPalTransactions,
  fetchPayPalPlans,
  fetchPayPalWebhookEndpoints,
  fetchPayPalWebhookEvents,
} from "@/lib/paypal-api";
import {
  replaceTransactions,
  replacePlans,
  replaceWebhookEndpoints,
  setSyncMeta,
  clearAllSyncedData,
  clearSubscribers,
  getConfig,
  setConfig,
  addSyncRun,
  getDataSource,
  setDataSource,
  type DataSource,
  type SyncDataType,
} from "@/lib/sync-store";
import { forcedOfflineByEnv } from "@/lib/env";
import { seedOfflineData } from "@/lib/emulator/seed";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SyncResult {
  success: boolean;
  error?: string;
  counts?: Partial<Record<SyncDataType, number>>;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * PayPal's Transaction Search API rejects date ranges over 31 days, so the
 * window is clamped on read too — a larger value persisted by an older
 * build would otherwise make every sync fail with a 400.
 */
const MAX_SYNC_DAYS = 31;

async function getSyncDays(): Promise<number> {
  const raw = await getConfig("sync_days", "7");
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_SYNC_DAYS) : 7;
}

/**
 * A successful real sync replaces the synced_* tables outright, but two more
 * stores hold offline-mode artifacts sync has nothing to replace them with:
 *
 *   subscribers    — seeded samples + emulator-created rows. Genuine rows only
 *                    ever arrive via webhooks AFTER real mode starts, so before
 *                    the first real sync every row in there is fake.
 *   webhook_events — seeded MOCK-RCV-* samples and emulator/simulator-fired
 *                    WH-MOCK-* deliveries from offline play.
 *
 * Wipe both when this sync is the exit from mock/offline (prevSource anything
 * but "real"). Once in real mode, subsequent syncs must NOT touch subscribers —
 * they accumulate from real webhooks and there is no PayPal API to refetch them.
 */
async function purgeMockArtifactsOnFirstRealSync(
  prevSource: DataSource | null,
): Promise<void> {
  if (prevSource === "real") return;
  await clearSubscribers();
  await clearMockEvents();
}

// ─── Actions ─────────────────────────────────────────────────────────────────

/**
 * Sync all PayPal data types in parallel.
 * On success, all dashboard pages re-render with live data.
 */
export async function syncAll(): Promise<SyncResult> {
  const runId = `run-${Date.now()}`;
  const startedAt = new Date().toISOString();

  // No reachable PayPal account (no credentials) → reload the sample dataset
  // and stay offline. "Sync" here just refreshes the samples.
  if (forcedOfflineByEnv()) {
    await seedOfflineData();
    revalidatePath("/dashboard", "layout");
    eventBus.emit(REFRESH_UI);
    return { success: true, counts: {} };
  }

  // Credentials are present. Pulling real data is the exit from mock mode, so
  // flip the source to "real" BEFORE calling PayPal — otherwise getApiBase and
  // getPayPalToken would still resolve to the emulator. Revert on failure so a
  // transient error doesn't strand the developer out of their working samples.
  const prevSource = await getDataSource();
  await setDataSource("real");

  try {
    const [token, days] = await Promise.all([getPayPalToken(), getSyncDays()]);

    const [transactions, plans, endpoints, events] = await Promise.all([
      fetchPayPalTransactions(token, days),
      fetchPayPalPlans(token),
      fetchPayPalWebhookEndpoints(token),
      fetchPayPalWebhookEvents(token),
    ]);

    await Promise.all([
      replaceTransactions(transactions).then(() =>
        setSyncMeta("transactions", transactions.length),
      ),
      replacePlans(plans).then(() => setSyncMeta("plans", plans.length)),
      replaceWebhookEndpoints(endpoints).then(() =>
        setSyncMeta("webhook_endpoints", endpoints.length),
      ),
      setSyncMeta("webhook_events", events.length),
    ]);

    // Leaving mock mode: remove the sample subscribers and synthetic events
    // that a table replace can't reach, so no mock rows sit next to real data.
    await purgeMockArtifactsOnFirstRealSync(prevSource);

    const counts = {
      transactions: transactions.length,
      plans: plans.length,
      webhook_endpoints: endpoints.length,
      webhook_events: events.length,
    };

    // Record this sync run in history
    await addSyncRun({
      id: runId,
      startedAt,
      finishedAt: new Date().toISOString(),
      success: true,
      error: null,
      counts,
      kind: "sync",
    });

    // Re-render all dashboard pages so they pick up the synced data
    revalidatePath("/dashboard", "layout");
    eventBus.emit(REFRESH_UI);

    return { success: true, counts };
  } catch (err) {
    const error = err instanceof Error ? err.message : "Sync failed";

    // Failed to reach PayPal — if we came from mock mode, stay offline.
    if (prevSource === "mock") await setDataSource("mock");

    // Record the failure
    await addSyncRun({
      id: runId,
      startedAt,
      finishedAt: new Date().toISOString(),
      success: false,
      error,
      counts: {},
      kind: "sync",
    }).catch(() => undefined);

    return { success: false, error };
  }
}

/**
 * Sync a single data type. Useful when only one section needs refreshing.
 */
export async function syncDataType(type: SyncDataType): Promise<SyncResult> {
  const runId = `run-${Date.now()}`;
  const startedAt = new Date().toISOString();

  // No credentials → just refresh the offline samples.
  if (forcedOfflineByEnv()) {
    await seedOfflineData();
    revalidatePath("/dashboard", "layout");
    eventBus.emit(REFRESH_UI);
    return { success: true, counts: { [type]: 0 } as SyncResult["counts"] };
  }

  // Pulling real data exits mock mode (see syncAll). Flip first so the API
  // client resolves to PayPal, not the emulator; revert on failure.
  const prevSource = await getDataSource();
  await setDataSource("real");

  try {
    const [token, days] = await Promise.all([getPayPalToken(), getSyncDays()]);

    switch (type) {
      case "transactions": {
        const items = await fetchPayPalTransactions(token, days);
        await replaceTransactions(items);
        await setSyncMeta("transactions", items.length);
        await purgeMockArtifactsOnFirstRealSync(prevSource);
        await addSyncRun({
          id: runId,
          startedAt,
          finishedAt: new Date().toISOString(),
          success: true,
          error: null,
          counts: { transactions: items.length },
          kind: "sync",
        });
        revalidatePath("/dashboard/orders");
        revalidatePath("/dashboard");
        eventBus.emit(REFRESH_UI);
        return { success: true, counts: { transactions: items.length } };
      }
      case "plans": {
        const items = await fetchPayPalPlans(token);
        await replacePlans(items);
        await setSyncMeta("plans", items.length);
        await purgeMockArtifactsOnFirstRealSync(prevSource);
        await addSyncRun({
          id: runId,
          startedAt,
          finishedAt: new Date().toISOString(),
          success: true,
          error: null,
          counts: { plans: items.length },
          kind: "sync",
        });
        revalidatePath("/dashboard/subscriptions");
        revalidatePath("/dashboard");
        eventBus.emit(REFRESH_UI);
        return { success: true, counts: { plans: items.length } };
      }
      case "webhook_endpoints": {
        const items = await fetchPayPalWebhookEndpoints(token);
        await replaceWebhookEndpoints(items);
        await setSyncMeta("webhook_endpoints", items.length);
        await purgeMockArtifactsOnFirstRealSync(prevSource);
        await addSyncRun({
          id: runId,
          startedAt,
          finishedAt: new Date().toISOString(),
          success: true,
          error: null,
          counts: { webhook_endpoints: items.length },
          kind: "sync",
        });
        revalidatePath("/dashboard/webhooks");
        eventBus.emit(REFRESH_UI);
        return { success: true, counts: { webhook_endpoints: items.length } };
      }
      case "webhook_events": {
        const items = await fetchPayPalWebhookEvents(token);
        await setSyncMeta("webhook_events", items.length);
        await purgeMockArtifactsOnFirstRealSync(prevSource);
        await addSyncRun({
          id: runId,
          startedAt,
          finishedAt: new Date().toISOString(),
          success: true,
          error: null,
          counts: { webhook_events: items.length },
          kind: "sync",
        });
        eventBus.emit(REFRESH_UI);
        return { success: true, counts: { webhook_events: items.length } };
      }
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : "Sync failed";
    if (prevSource === "mock") await setDataSource("mock");
    await addSyncRun({
      id: runId,
      startedAt,
      finishedAt: new Date().toISOString(),
      success: false,
      error,
      counts: { [type]: 0 } as Partial<Record<SyncDataType, number>>,
      kind: "sync",
    }).catch(() => undefined);
    return { success: false, error };
  }
}

// ─── Mock received-webhook events for the event feed ─────────────────────────

const now = new Date();
function daysAgo(d: number, h = 0, m = 0) {
  return new Date(
    now.getTime() - (d * 86_400 + h * 3_600 + m * 60) * 1000,
  ).toISOString();
}

function mockHeaders(id: string, t: string): Record<string, string> {
  return {
    "content-type": "application/json",
    "paypal-transmission-id": id,
    "paypal-auth-algo": "SHA256withRSA",
    "paypal-cert-url":
      "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42",
    "paypal-transmission-time": t,
  };
}

const MOCK_RECEIVED_EVENTS: ReceivedEvent[] = [
  {
    id: "MOCK-RCV-001",
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: daysAgo(0, 2),
    headers: mockHeaders("MOCK-RCV-001", daysAgo(0, 2)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-001",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: {
        id: "ORD-2R5P8M",
        status: "COMPLETED",
        amount: { value: "149.99", currency_code: "USD" },
      },
    }),
    forwarded: true,
    attempts: [
      {
        timestamp: daysAgo(0, 2),
        targetUrl: "http://localhost:3000/api/webhooks/paypal",
        status: 200,
        latencyMs: 38,
      },
    ],
  },
  {
    id: "MOCK-RCV-002",
    type: "BILLING.SUBSCRIPTION.ACTIVATED",
    receivedAt: daysAgo(1, 3),
    headers: mockHeaders("MOCK-RCV-002", daysAgo(1, 3)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-002",
      event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
      resource: {
        id: "I-SC2JK7MNPX38",
        status: "ACTIVE",
        plan_id: "P-PRO-MONTHLY",
      },
    }),
    forwarded: true,
    attempts: [
      {
        timestamp: daysAgo(1, 3),
        targetUrl: "http://localhost:3000/api/webhooks/paypal",
        status: 200,
        latencyMs: 55,
      },
    ],
  },
  {
    id: "MOCK-RCV-003",
    type: "PAYMENT.CAPTURE.DENIED",
    receivedAt: daysAgo(2, 1),
    headers: mockHeaders("MOCK-RCV-003", daysAgo(2, 1)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-003",
      event_type: "PAYMENT.CAPTURE.DENIED",
      resource: {
        id: "ORD-6D3K9N",
        status: "DECLINED",
        amount: { value: "299.00", currency_code: "USD" },
      },
    }),
    forwarded: false,
    attempts: [
      {
        timestamp: daysAgo(2, 1),
        targetUrl: "http://localhost:3000/api/webhooks/paypal",
        status: 500,
        latencyMs: 120,
        error: "Internal Server Error",
      },
    ],
  },
  {
    id: "MOCK-RCV-004",
    type: "BILLING.SUBSCRIPTION.PAYMENT.COMPLETED",
    receivedAt: daysAgo(3, 4),
    headers: mockHeaders("MOCK-RCV-004", daysAgo(3, 4)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-004",
      event_type: "BILLING.SUBSCRIPTION.PAYMENT.COMPLETED",
      resource: {
        id: "I-SC2JK7MNPX38",
        plan_id: "P-PRO-MONTHLY",
        billing_info: {
          last_payment: { amount: { value: "49.00", currency_code: "USD" } },
        },
      },
    }),
    forwarded: true,
    attempts: [
      {
        timestamp: daysAgo(3, 4),
        targetUrl: "http://localhost:3000/api/webhooks/paypal",
        status: 200,
        latencyMs: 44,
      },
    ],
  },
  {
    id: "MOCK-RCV-005",
    type: "CHECKOUT.ORDER.APPROVED",
    receivedAt: daysAgo(4, 2),
    headers: mockHeaders("MOCK-RCV-005", daysAgo(4, 2)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-005",
      event_type: "CHECKOUT.ORDER.APPROVED",
      resource: {
        id: "ORD-7A1C4J",
        status: "APPROVED",
        purchase_units: [{ amount: { value: "49.00", currency_code: "USD" } }],
      },
    }),
    forwarded: true,
    attempts: [
      {
        timestamp: daysAgo(4, 2),
        targetUrl: "http://localhost:3000/api/webhooks/paypal",
        status: 200,
        latencyMs: 61,
      },
    ],
  },
  {
    id: "MOCK-RCV-006",
    type: "PAYMENT.CAPTURE.REFUNDED",
    receivedAt: daysAgo(5, 1),
    headers: mockHeaders("MOCK-RCV-006", daysAgo(5, 1)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-006",
      event_type: "PAYMENT.CAPTURE.REFUNDED",
      resource: {
        id: "ORD-8H5T3Y",
        status: "REFUNDED",
        amount: { value: "199.00", currency_code: "USD" },
      },
    }),
    forwarded: true,
    attempts: [
      {
        timestamp: daysAgo(5, 1),
        targetUrl: "http://localhost:3000/api/webhooks/paypal",
        status: 200,
        latencyMs: 29,
      },
    ],
  },
  {
    id: "MOCK-RCV-007",
    type: "BILLING.SUBSCRIPTION.CANCELLED",
    receivedAt: daysAgo(6, 5),
    headers: mockHeaders("MOCK-RCV-007", daysAgo(6, 5)),
    rawBody: JSON.stringify({
      id: "MOCK-RCV-007",
      event_type: "BILLING.SUBSCRIPTION.CANCELLED",
      resource: {
        id: "I-MO6VC9Q3PX22",
        status: "CANCELLED",
        plan_id: "P-STARTER-MONTHLY",
      },
    }),
    forwarded: true,
    attempts: [
      {
        timestamp: daysAgo(6, 5),
        targetUrl: "http://localhost:3000/api/webhooks/paypal",
        status: 503,
        latencyMs: 3000,
        error: "Service Unavailable",
      },
      {
        timestamp: daysAgo(6, 4, 59),
        targetUrl: "http://localhost:3000/api/webhooks/paypal",
        status: 200,
        latencyMs: 41,
      },
    ],
  },
];

/**
 * Load sample data and force offline mode.
 *
 * Sets the data source to "mock" so Studio behaves exactly as it would with no
 * credentials — every call hits the emulator — even when real keys are present.
 * The layout's seed step repopulates the tables; clicking Sync (with
 * credentials) switches back to live data.
 */
export async function loadMockData(): Promise<void> {
  const startedAt = new Date().toISOString();
  await clearAllSyncedData();
  await clearAllEvents();
  for (const event of MOCK_RECEIVED_EVENTS) {
    await addEvent(event).catch(() => undefined);
  }
  await setDataSource("mock");
  await addSyncRun({
    id: `mock-${Date.now()}`,
    startedAt,
    finishedAt: new Date().toISOString(),
    success: true,
    error: null,
    counts: {},
    kind: "mock_load",
  });
  revalidatePath("/dashboard", "layout");
  eventBus.emit(REFRESH_UI);
}

/**
 * Update the sync window (number of days to fetch on next sync).
 * Stored in SQLite so it persists across restarts without .env changes.
 * Capped at 31 days — the Transaction Search API's maximum range per request.
 */
export async function updateSyncDays(days: number): Promise<void> {
  const clamped = Math.max(1, Math.min(MAX_SYNC_DAYS, days));
  await setConfig("sync_days", String(clamped));
  revalidatePath("/dashboard/settings");
}
