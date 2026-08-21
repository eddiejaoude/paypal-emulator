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
import { clearMockEvents } from "@/lib/webhook-store";
import { clearDisputes } from "@/lib/dispute-store";
import { clearSampleApiLogs } from "@/lib/api-log-store";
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
  // Disputes are offline artifacts too — there is no real dispute sync yet.
  await clearDisputes();
  // Sample request logs are fiction; the developer's own recorded requests
  // (real recordings, even against the emulator) are kept.
  await clearSampleApiLogs();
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

/**
 * Load sample data and force offline mode.
 *
 * Wipes synced data (including any real subscribers), then seeds the full
 * sample dataset in one pass. seedOfflineData records the mock_load run and
 * marks the data source as "mock" — so Studio behaves exactly as it would
 * with no credentials, even when real keys are present — and emits the UI
 * refresh itself. Clicking Sync (with credentials) switches back to live data.
 */
export async function loadMockData(): Promise<void> {
  await clearAllSyncedData();
  await seedOfflineData();
  revalidatePath("/dashboard", "layout");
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
