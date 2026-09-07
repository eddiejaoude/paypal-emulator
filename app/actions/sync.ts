"use server";

/**
 * Sync Server Actions — pull real PayPal data into Studio's local SQLite store.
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
import { pinnedOfflineByEnv } from "@/lib/env-flags";
import {
  MODE_CONTROL_LABEL,
  MODE_LABEL,
  OFFLINE_PIN_HINT,
} from "@/lib/mode-copy";
import { isOffline } from "@/lib/env";
import {
  type DataSource,
  hasStoredCredentials,
  resolveDbEnv,
} from "@/lib/state-store";
import { withDbEnv } from "@/lib/db";
import { NO_SANDBOX_CREDENTIALS_MESSAGE } from "@/lib/credential-profiles";
import { DEFAULT_SYNC_DAYS, parseSyncDays } from "@/lib/dashboard-metrics";
import { seedOfflineData, ensureOfflineSeed } from "@/lib/emulator/seed";
import { nowIso } from "@/lib/now";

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

// ─── Actions ─────────────────────────────────────────────────────────────────

/**
 * Sync all PayPal data types in parallel.
 * On success, all dashboard pages re-render with the freshly synced data.
 */
export async function syncAll(): Promise<SyncResult> {
  const runId = `run-${Date.now()}`;
  const startedAt = nowIso();

  // Two questions, two answers. Collapsing them is what broke each in turn.
  //
  // The operator pinned offline (STUDIO_OFFLINE=1), so there is no real
  // account to reach whatever is stored: "sync" here can only mean refreshing
  // the samples, and webhook deliveries Studio received are left alone (see
  // seedOfflineData).
  if (pinnedOfflineByEnv()) {
    await seedOfflineData();
    refreshDashboard({ broadcast: true });
    return { success: true, counts: {} };
  }

  // No stored sandbox profile is a REFUSAL, not a reseed. Reseeding used to
  // answer this case too, so an agent (or a developer) asking for real data
  // got sample data and a green tick — and the MCP `sync` tool's own
  // description promises the refusal. What must NOT come through here is the
  // header's "Reload samples" button: it asks for samples by name, so it
  // calls reloadSamples(), which needs no credential to say yes. Pointing it
  // at this action is how "Start offline instead" ended up with a red "No
  // sandbox credentials" banner under a button labelled "Reload samples".
  if (!hasStoredCredentials()) return fail(NO_SANDBOX_CREDENTIALS_MESSAGE);

  // Credentials are present. Pulling real data is the exit from mock mode, so
  // flip the source to "real" BEFORE calling PayPal — otherwise getApiBase and
  // getPayPalToken would still resolve to the emulator. Revert on failure so a
  // transient error doesn't strand the developer out of their working samples.
  const prevSource = await getDataSource();
  await setDataSource("real");

  // The environment is resolved ONCE, here — after the flip, before the token,
  // so the file and the credentials come from the same instant — and the whole
  // run is pinned to it. Every store write underneath calls getDb(), which
  // re-resolved the ACTIVE profile at write time: clicking "Use" on another
  // profile while a sync was in flight ran profile A's
  // `DELETE FROM synced_transactions` + inserts against profile B's file and
  // marked B synced with A's data. `withDbEnv` is AsyncLocalStorage, so the
  // pin holds across every await in the run, the failure record included —
  // that row belongs to the environment the sync was attempted against.
  const env = resolveDbEnv();
  return withDbEnv(env, () => runFullSync(runId, startedAt, prevSource));
}

/** The body of {@link syncAll}, pinned to one environment by its caller. */
async function runFullSync(
  runId: string,
  startedAt: string,
  prevSource: DataSource | null,
): Promise<SyncResult> {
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
      finishedAt: nowIso(),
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
      finishedAt: nowIso(),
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
  const startedAt = nowIso();

  // Offline pinned by the operator → just refresh the offline samples. No
  // stored profile refuses instead, and asking for samples by name is
  // reloadSamples()'s job, not this one — both for the reasons spelled out in
  // syncAll.
  if (pinnedOfflineByEnv()) {
    await seedOfflineData();
    refreshDashboard({ broadcast: true });
    return { success: true, counts: { [type]: 0 } as SyncResult["counts"] };
  }
  if (!hasStoredCredentials()) return fail(NO_SANDBOX_CREDENTIALS_MESSAGE);

  // Pulling real data exits mock mode (see syncAll). Flip first so the API
  // client resolves to PayPal, not the emulator; revert on failure.
  const prevSource = await getDataSource();
  await setDataSource("real");

  // Pinned to one environment for the whole run, exactly as in syncAll and
  // for the same reason: the token and the file have to be the same profile's.
  const env = resolveDbEnv();
  return withDbEnv(env, () => runTypeSync(type, runId, startedAt, prevSource));
}

/** The body of {@link syncDataType}, pinned to one environment by its caller. */
async function runTypeSync(
  type: SyncDataType,
  runId: string,
  startedAt: string,
  prevSource: DataSource | null,
): Promise<SyncResult> {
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
          finishedAt: nowIso(),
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
          finishedAt: nowIso(),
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
          finishedAt: nowIso(),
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
          finishedAt: nowIso(),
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
      finishedAt: nowIso(),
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
 * Reseed the offline sample dataset. This is what the header's "Reload
 * samples" button calls.
 *
 * It has to work with ZERO profiles and no STUDIO_OFFLINE, because that is
 * exactly the state the wizard's "Start offline instead" produces, and it is
 * the state the button is labelled for. `syncAll()` cannot serve it: that
 * action reseeds only under the environment pin and refuses without a stored
 * profile, so a developer who chose offline pressed a button reading "Reload
 * samples" and got a red "No sandbox credentials" banner while nothing
 * reseeded. The e2e suite could not see it either — every offline test server
 * pins STUDIO_OFFLINE=1, which exercises the one branch that did reseed.
 *
 * So neither the pin nor the profile list is consulted here. The resolved
 * MODE is, and it is the only guard: `seedOfflineData()` writes through
 * whichever database the current data source names and records "mock" only
 * afterwards, so running it while Studio is pointed at the sandbox would pour
 * sample rows into the active profile's database (`sandbox.<profileId>.db`).
 */
export async function reloadSamples(): Promise<ActionResult> {
  if (!(await isOffline())) {
    return fail(
      `Studio is pointed at PayPal's sandbox, so reseeding here would pour ` +
        `sample rows into the active sandbox app's database. Switch to the ` +
        `${MODE_LABEL.offline.toLowerCase()} with ${MODE_CONTROL_LABEL} in ` +
        `the sidebar first.`,
    );
  }
  await seedOfflineData();
  refreshDashboard({ broadcast: true });
  return { success: true };
}

/**
 * Switch to the local emulator ("offline" mode) — non-destructive.
 *
 * Flips the data source to "mock" (which points every store at offline.db) and
 * seeds the sample dataset only if that file is empty. Nothing is wiped: a
 * sandbox app's data lives in its own file and is untouched, and coming back
 * later shows the same offline.db state as before. Switching to PayPal's
 * sandbox (with a stored profile) points back at that profile's own file.
 */
export async function loadMockData(): Promise<void> {
  await setDataSource("mock");
  await ensureOfflineSeed();
  refreshDashboard({ broadcast: true });
}

/**
 * Switch to PayPal's sandbox ("sandbox" mode) — non-destructive, and does NOT
 * sync.
 *
 * Just points every store at the ACTIVE PROFILE's file by flipping the data
 * source to "real", so the last-synced sandbox state (subscribers included)
 * shows immediately.
 * Syncing is the caller's move: the EnvToggle runs syncAll() itself right
 * after this when sandbox has never synced (so the first switch lands on
 * data), and otherwise leaves refreshing to the header's Sync button.
 *
 * Refuses when there is no stored sandbox profile, and separately when the
 * operator pinned offline: those used to share one message, which told a
 * developer running with STUDIO_OFFLINE=1 to add credentials they already
 * had. Each refusal now names the thing that actually has to change.
 */
export async function switchToSandbox(): Promise<SyncResult> {
  if (pinnedOfflineByEnv()) return fail(OFFLINE_PIN_HINT);
  if (!hasStoredCredentials()) return fail(NO_SANDBOX_CREDENTIALS_MESSAGE);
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
