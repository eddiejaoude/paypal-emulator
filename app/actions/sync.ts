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

import {
  type ActionResult,
  fail,
  refreshDashboard,
} from "@/app/actions/result";
import {
  getPayPalToken,
  fetchPayPalTransactions,
  fetchPayPalPlans,
  fetchPayPalWebhookEndpoints,
  fetchPayPalWebhookEvents,
} from "@/lib/paypal-api";
import {
  replacePayments,
  replacePlans,
  replaceWebhookEndpoints,
  setSyncMeta,
  getConfig,
  setConfig,
  getTransactionFilters,
  setTransactionFilters,
  addSyncRun,
  getDataSource,
  setDataSource,
  type SyncDataType,
  type SyncRunCounts,
} from "@/lib/sync-store";
import type { TransactionSearchFilters } from "@/lib/transaction-filters";
import { forcedOfflineByEnv, getEnvironment } from "@/lib/env";
import { DEFAULT_SYNC_DAYS, parseSyncDays } from "@/lib/dashboard-metrics";
import { seedOfflineData, ensureOfflineSeed } from "@/lib/emulator/seed";

// ─── Types ────────────────────────────────────────────────────────────────────

export type SyncResult = ActionResult<{ counts?: SyncRunCounts }>;

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * The sync window, in days. One parser, shared with every surface that
 * LABELS the window (Overview, Sync History, the header chip) — a label
 * derived from a different reading of `sync_days` than the fetch is exactly
 * the drift #4 was about.
 */
async function getSyncDays(): Promise<number> {
  return parseSyncDays(await getConfig("sync_days", String(DEFAULT_SYNC_DAYS)));
}

/**
 * Refuse a data-source flip that would silently move a LIVE-configured Studio
 * out of offline and onto the live account. syncAll/syncDataType/switchToSandbox
 * all do `setDataSource("real")`, which resolves to "live" when
 * PAYPAL_ENVIRONMENT=live — so an agent (or a stray click) asking to "sync" or
 * "switch to sandbox" while parked offline would land on live.
 *
 * Only the offline-by-choice case (`dataSource === "mock"`) is blocked: a null
 * or "real" source already resolves to live in a live-configured process, so
 * this is genuinely the offline→live jump, and a deliberately-live Studio can
 * still sync its live data. Mirrors the dashboard, which locks its EnvToggle
 * whenever `isLiveEnv` (app/dashboard/layout.tsx).
 */
function liveEscalationBlocked(currentSource: string | null): string | null {
  if (getEnvironment() === "live" && currentSource === "mock") {
    return (
      "Refusing to leave offline mode: Studio is configured for the LIVE " +
      "environment (PAYPAL_ENVIRONMENT=live), so syncing real data now would " +
      "target your live account. Set PAYPAL_ENVIRONMENT=sandbox to sync safely."
    );
  }
  return null;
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
  // and stay offline. "Sync" here just refreshes the samples: webhook
  // deliveries Studio received are left alone (see seedOfflineData).
  if (forcedOfflineByEnv()) {
    await seedOfflineData();
    refreshDashboard({ broadcast: true });
    return { success: true, counts: {} };
  }

  // Credentials are present. Pulling real data is the exit from mock mode, so
  // flip the source to "real" BEFORE calling PayPal — otherwise getApiBase and
  // getPayPalToken would still resolve to the emulator. Revert on failure so a
  // transient error doesn't strand the developer out of their working samples.
  const prevSource = await getDataSource();
  const escalation = liveEscalationBlocked(prevSource);
  if (escalation) return fail(escalation);
  await setDataSource("real");

  try {
    const [token, days, filters] = await Promise.all([
      getPayPalToken(),
      getSyncDays(),
      getTransactionFilters(),
    ]);

    const [transactions, plans, endpoints, events] = await Promise.all([
      fetchPayPalTransactions(token, days, filters),
      fetchPayPalPlans(token),
      fetchPayPalWebhookEndpoints(token),
      fetchPayPalWebhookEvents(token),
    ]);

    const [{ removed }] = await Promise.all([
      replacePayments(transactions).then(async (result) => {
        await setSyncMeta("transactions", transactions.length);
        return result;
      }),
      replacePlans(plans).then(() => setSyncMeta("plans", plans.length)),
      replaceWebhookEndpoints(endpoints).then(() =>
        setSyncMeta("webhook_endpoints", endpoints.length),
      ),
      setSyncMeta("webhook_events", events.length),
    ]);

    const counts: SyncRunCounts = {
      transactions: transactions.length,
      plans: plans.length,
      webhook_endpoints: endpoints.length,
      webhook_events: events.length,
      // Only when it happened: a sync that dropped stored rows — narrowing
      // the window is the usual cause — says so in the run history instead
      // of reporting the write and staying quiet about the deletion.
      ...(removed > 0 && { removed }),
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
    refreshDashboard({ broadcast: true });

    return { success: true, counts };
  } catch (err) {
    const error = err instanceof Error ? err.message : "Sync failed";

    // Record the failure FIRST, while the data source still says "real" — the
    // run belongs to the environment the sync was attempted against, and each
    // environment has its own history file now.
    await addSyncRun({
      id: runId,
      startedAt,
      finishedAt: new Date().toISOString(),
      success: false,
      error,
      counts: {},
      kind: "sync",
    }).catch(() => undefined);

    // Failed to reach PayPal — if we came from mock mode, stay offline.
    if (prevSource === "mock") await setDataSource("mock");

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
    refreshDashboard({ broadcast: true });
    return { success: true, counts: { [type]: 0 } as SyncResult["counts"] };
  }

  // Pulling real data exits mock mode (see syncAll). Flip first so the API
  // client resolves to PayPal, not the emulator; revert on failure.
  const prevSource = await getDataSource();
  const escalation = liveEscalationBlocked(prevSource);
  if (escalation) return fail(escalation);
  await setDataSource("real");

  try {
    const [token, days] = await Promise.all([getPayPalToken(), getSyncDays()]);

    switch (type) {
      case "transactions": {
        const items = await fetchPayPalTransactions(
          token,
          days,
          await getTransactionFilters(),
        );
        const { removed } = await replacePayments(items);
        await setSyncMeta("transactions", items.length);
        const counts: SyncRunCounts = {
          transactions: items.length,
          ...(removed > 0 && { removed }),
        };
        await addSyncRun({
          id: runId,
          startedAt,
          finishedAt: new Date().toISOString(),
          success: true,
          error: null,
          counts,
          kind: "sync",
        });
        refreshDashboard({
          paths: ["/dashboard/payments", "/dashboard"],
          broadcast: true,
        });
        return { success: true, counts };
      }
      case "plans": {
        const items = await fetchPayPalPlans(token);
        await replacePlans(items);
        await setSyncMeta("plans", items.length);
        await addSyncRun({
          id: runId,
          startedAt,
          finishedAt: new Date().toISOString(),
          success: true,
          error: null,
          counts: { plans: items.length },
          kind: "sync",
        });
        refreshDashboard({
          paths: ["/dashboard/subscriptions", "/dashboard"],
          broadcast: true,
        });
        return { success: true, counts: { plans: items.length } };
      }
      case "webhook_endpoints": {
        const items = await fetchPayPalWebhookEndpoints(token);
        await replaceWebhookEndpoints(items);
        await setSyncMeta("webhook_endpoints", items.length);
        await addSyncRun({
          id: runId,
          startedAt,
          finishedAt: new Date().toISOString(),
          success: true,
          error: null,
          counts: { webhook_endpoints: items.length },
          kind: "sync",
        });
        refreshDashboard({ paths: ["/dashboard/webhooks"], broadcast: true });
        return { success: true, counts: { webhook_endpoints: items.length } };
      }
      case "webhook_events": {
        const items = await fetchPayPalWebhookEvents(token);
        await setSyncMeta("webhook_events", items.length);
        await addSyncRun({
          id: runId,
          startedAt,
          finishedAt: new Date().toISOString(),
          success: true,
          error: null,
          counts: { webhook_events: items.length },
          kind: "sync",
        });
        refreshDashboard({ paths: [], broadcast: true });
        return { success: true, counts: { webhook_events: items.length } };
      }
      default:
        // Unknown type after the source was already flipped to "real" — throw
        // so the catch below reverts it (the switch is otherwise exhaustive,
        // but a bad value crossing the type boundary must not fall through and
        // strand the data source).
        throw new Error(`Unknown sync type: ${String(type)}`);
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : "Sync failed";
    // Record first (into the attempted environment's history), then revert.
    await addSyncRun({
      id: runId,
      startedAt,
      finishedAt: new Date().toISOString(),
      success: false,
      error,
      counts: { [type]: 0 } as Partial<Record<SyncDataType, number>>,
      kind: "sync",
    }).catch(() => undefined);
    if (prevSource === "mock") await setDataSource("mock");
    return { success: false, error };
  }
}

/**
 * Switch to offline mode — non-destructive.
 *
 * Flips the data source to "mock" (which points every store at offline.db) and
 * seeds the sample dataset only if that file is empty. Nothing is wiped: a real
 * environment's data lives in its own file and is untouched, and returning to
 * offline later shows the same offline.db state as before. Switching to Sandbox
 * (with credentials) points back at sandbox.db.
 */
export async function loadMockData(): Promise<void> {
  await setDataSource("mock");
  await ensureOfflineSeed();
  refreshDashboard({ broadcast: true });
}

/**
 * Switch to sandbox mode — non-destructive, and does NOT sync.
 *
 * Just points every store at sandbox.db by flipping the data source to "real",
 * so the last-synced sandbox state (subscribers included) shows immediately.
 * Syncing is the caller's move: the EnvToggle runs syncAll() itself right
 * after this when sandbox has never synced (so the first switch lands on
 * data), and otherwise leaves refreshing to the header's Sync button. Returns
 * an error if no sandbox credentials are configured (the toggle is locked in
 * that case anyway).
 */
export async function switchToSandbox(): Promise<SyncResult> {
  if (forcedOfflineByEnv()) {
    return {
      success: false,
      error: "Add sandbox credentials in Settings to switch to Sandbox.",
    };
  }
  // "Sandbox" is unreachable in a live-configured process — setDataSource("real")
  // would resolve to LIVE, not sandbox. Refuse rather than silently escalate.
  if (getEnvironment() === "live") {
    return {
      success: false,
      error:
        "Studio is configured for the LIVE environment (PAYPAL_ENVIRONMENT=live), " +
        "so Sandbox is not available. Set PAYPAL_ENVIRONMENT=sandbox to use it.",
    };
  }
  await setDataSource("real");
  refreshDashboard({ broadcast: true });
  return { success: true };
}

/**
 * Update the sync window (number of days to fetch on next sync).
 * Stored in SQLite so it persists across restarts without .env changes.
 *
 * Normalised through the same parser the fetch and every label use, so what
 * the settings page shows, what the Overview says it covers, and what the
 * next sync asks PayPal for are one number.
 *
 * Revalidates the whole dashboard, not just Settings: the Overview and Sync
 * History print this window, so leaving them cached would put the old window
 * on screen next to the new setting.
 */
export async function updateSyncDays(days: number): Promise<void> {
  await setConfig("sync_days", String(parseSyncDays(days)));
  refreshDashboard();
}

/**
 * Update the PayPal-side transaction filters the next sync will send.
 *
 * These do NOT re-filter what is already stored: a sync fetches a slice of
 * PayPal's report, and narrowing the slice only changes the NEXT fetch. The
 * Payments filter says so on screen, because a control that looked like it
 * hid rows and actually changed a fetch would be the worst of both.
 *
 * Returns the filters as they were stored — normalised, so a value PayPal
 * would refuse comes back absent instead of silently kept.
 */
export async function updateTransactionFilters(
  filters: TransactionSearchFilters,
): Promise<ActionResult<{ filters: TransactionSearchFilters }>> {
  // `parseTransactionFilters` trims and upper-cases each field, so a value
  // that is not a string reaches `.trim()` and throws — a Server Action that
  // answers a bad POST with a Next.js digest instead of a reason. Each field
  // is optional; only its type is decided here, because which VALUES PayPal
  // will accept is lib/transaction-filters.ts's to know.
  const wellShaped =
    typeof filters === "object" &&
    filters !== null &&
    [filters.status, filters.type, filters.currency].every(
      (field) =>
        field === undefined || field === null || typeof field === "string",
    );
  if (!wellShaped) {
    return {
      ...fail("Filters must be text: a status, a type and a currency."),
      // The stored filters, so a refused save leaves the form showing what
      // the next sync will actually send.
      filters: await getTransactionFilters(),
    };
  }

  const stored = await setTransactionFilters(filters);
  refreshDashboard({ paths: ["/dashboard/payments", "/dashboard/settings"] });
  return { success: true, filters: stored };
}
