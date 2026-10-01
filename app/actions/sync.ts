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
 *
 * Every action goes through `assertLocalRequest`: a sync spends the stored
 * credentials, and the rest switch the data source or rewrite sync settings,
 * so a tunnelled or cross-origin caller is refused here rather than left to
 * proxy.ts alone (#525).
 */

import {
  type ActionResult,
  assertLocalRequest,
  fail,
  refreshDashboard,
  thrownMessage,
  refuseInSnapshot,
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
  hasSynced,
  getDataSource,
  setDataSource,
  SYNC_DATA_TYPES,
  type SyncDataType,
  type SyncRunCounts,
} from "@/lib/sync-store";
import type { TransactionSearchFilters } from "@/lib/transaction-filters";
import type { SyncTypeFailure } from "@/lib/sync-data-types";
import { pinnedOfflineByEnv } from "@/lib/env-flags";
import {
  describeSyncFailures,
  MODE_CONTROL_LABEL,
  MODE_LABEL,
  OFFLINE_PIN_HINT,
  SNAPSHOT_LABEL,
  SYNC_NEXT_STEP,
  SYNC_SANDBOX_ACTION,
} from "@/lib/mode-copy";
import { isOffline } from "@/lib/env";
import {
  activeProfileIdSync,
  type DataSource,
  hasStoredCredentials,
  resolveDbEnv,
} from "@/lib/state-store";
import { envDbExists, withDbEnv } from "@/lib/db";
import { getTunnelState } from "@/lib/tunnel";
import { getPollerState } from "@/lib/poller";
import { emitTransfer } from "@/lib/event-bus";
import { NO_SANDBOX_CREDENTIALS_MESSAGE } from "@/lib/credential-profiles";
import { DEFAULT_SYNC_DAYS, parseSyncDays } from "@/lib/dashboard-metrics";
import { seedOfflineData, ensureOfflineSeed } from "@/lib/emulator/seed";
import { nowIso } from "@/lib/now";

// ─── Types ────────────────────────────────────────────────────────────────────

export type SyncResult = ActionResult<{
  counts?: SyncRunCounts;
  /**
   * The types a full sync lost while others landed. Present only on a PARTIAL
   * run: a clean run has nothing to report, and a run where every type failed
   * says so in its single `error`, which already names them all. A caller that
   * reads `success: true` and stops has to be told the rest of the story here,
   * because rows really were written and rows really are missing.
   */
  failures?: SyncTypeFailure[];
}>;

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
 * One data type's fetch and its store write, as a single unit that either
 * lands both or reports itself.
 *
 * They are paired here BECAUSE they have to fail together. The full sync used
 * to fetch all four types in one `Promise.all` and write them in a second, so
 * the first rejection abandoned three finished fetches AND every write: one
 * broken type (a sandbox without Transaction Search enabled answers 403 for
 * transactions and serves plans happily) wrote nothing at all, was recorded as
 * a total failure, and left the developer syncing the other three by hand.
 *
 * `setSyncMeta` belongs to the unit for the same reason: a type is stamped as
 * synced only when its own rows landed, so a partial run cannot claim a
 * timestamp for data it never fetched.
 *
 * Shared with runTypeSync, so the sync menu's per-type button and the full
 * sync cannot disagree about what syncing one type writes.
 */
const PULL: Record<SyncDataType, (token: string) => Promise<SyncRunCounts>> = {
  transactions: async (token) => {
    // The window and the PayPal-side filters are transactions' OWN inputs,
    // read inside the unit: as shared prerequisites of the whole run, an
    // unreadable `sync_days` or a bad stored filter stopped plans and both
    // webhook types as well, none of which sends either value to PayPal.
    const [days, filters] = await Promise.all([
      getSyncDays(),
      getTransactionFilters(),
    ]);
    const items = await fetchPayPalTransactions(token, days, filters);
    const { removed } = await replacePayments(items, "reporting", [
      "reporting",
    ]);
    await setSyncMeta("transactions", items.length);
    return {
      transactions: items.length,
      // Only when it happened: a sync that dropped stored rows — narrowing
      // the window is the usual cause — says so in the run history instead
      // of reporting the write and staying quiet about the deletion.
      ...(removed > 0 && { removed }),
    };
  },
  plans: async (token) => {
    const items = await fetchPayPalPlans(token);
    await replacePlans(items);
    await setSyncMeta("plans", items.length);
    return { plans: items.length };
  },
  webhook_endpoints: async (token) => {
    const items = await fetchPayPalWebhookEndpoints(token);
    await replaceWebhookEndpoints(items);
    await setSyncMeta("webhook_endpoints", items.length);
    return { webhook_endpoints: items.length };
  },
  // Deliveries stay on PayPal: this type only records how many it holds.
  webhook_events: async (token) => {
    const items = await fetchPayPalWebhookEvents(token);
    await setSyncMeta("webhook_events", items.length);
    return { webhook_events: items.length };
  },
};

/** The pages one type's rows appear on, revalidated after a per-type sync. */
const REFRESH_PATHS: Record<SyncDataType, string[]> = {
  transactions: ["/dashboard/payments", "/dashboard"],
  plans: ["/dashboard/subscriptions", "/dashboard"],
  webhook_endpoints: ["/dashboard/webhooks"],
  // Nothing renders PayPal-side deliveries: their count reaches the sync
  // menu through that menu's own fetch.
  webhook_events: [],
};

/** One unit's outcome, kept attached to the type it belongs to. */
type PullOutcome =
  | { ok: true; type: SyncDataType; counts: SyncRunCounts }
  | { ok: false; type: SyncDataType; error: string };

/**
 * One unit, settled. This never rejects, which is what lets the four run
 * under a plain `Promise.all` and still all be attempted. `allSettled` would
 * do the same job but hands back reasons with nothing attached to them, and
 * what a developer needs told is which TYPE broke, not that the second
 * promise did.
 */
async function attemptPull(
  type: SyncDataType,
  token: string,
): Promise<PullOutcome> {
  try {
    return { ok: true, type, counts: await PULL[type](token) };
  } catch (err) {
    return {
      ok: false,
      type,
      error: err instanceof Error ? err.message : `Could not sync ${type}`,
    };
  }
}

// ─── Actions ─────────────────────────────────────────────────────────────────

/**
 * Sync all PayPal data types in parallel, INDEPENDENTLY: every type is
 * attempted, whatever the others do, and whatever landed is written and
 * reported. On success, all dashboard pages re-render with the freshly
 * synced data.
 */
export async function syncAll(): Promise<SyncResult> {
  await assertLocalRequest("data sync");
  const frozen = refuseInSnapshot("Syncing");
  if (frozen) return frozen;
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
    // The typed nudge (#523): a reseed IS data moving into the stores, so
    // the pulse reports it as the inbound sync it visibly is.
    emitTransfer({ kind: "sync", direction: "inbound", outcome: "ok" });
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

/**
 * A run that landed nothing: recorded against the environment it was
 * attempted in, then undone.
 *
 * The record goes in FIRST, while the data source still says "real" — the run
 * belongs to the environment the sync was attempted against, and each
 * environment has its own history file. It is allowed to fail silently so a
 * broken history write cannot mask the reason the sync itself failed.
 */
async function abandonRun(
  runId: string,
  startedAt: string,
  prevSource: DataSource | null,
  error: string,
): Promise<SyncResult> {
  await addSyncRun({
    id: runId,
    startedAt,
    finishedAt: nowIso(),
    success: false,
    error,
    counts: {},
    kind: "sync",
  }).catch(() => undefined);

  // Nothing was reached — if we came from mock mode, stay offline, so a
  // transient error doesn't strand the developer out of their samples.
  if (prevSource === "mock") await setDataSource("mock");

  // A failed transfer is still a transfer attempt worth painting (#523):
  // nothing refreshed (no broadcast fired), so this typed frame is the only
  // signal open tabs get that the pull died.
  emitTransfer({ kind: "sync", direction: "inbound", outcome: "failed" });

  return { success: false, error };
}

/** The body of {@link syncAll}, pinned to one environment by its caller. */
async function runFullSync(
  runId: string,
  startedAt: string,
  prevSource: DataSource | null,
): Promise<SyncResult> {
  // The token is the one genuinely SHARED prerequisite: without it there is
  // nothing any type can attempt, so it stays a whole-run failure carrying
  // PayPal's own message (a rejected secret says exactly that, once).
  let token: string;
  try {
    token = await getPayPalToken();
  } catch (err) {
    const error = thrownMessage(
      "get an access token for the sync",
      err,
      SYNC_NEXT_STEP,
    );
    return abandonRun(runId, startedAt, prevSource, error);
  }

  const outcomes = await Promise.all(
    SYNC_DATA_TYPES.map((type) => attemptPull(type, token)),
  );

  const counts: SyncRunCounts = {};
  const failures: SyncTypeFailure[] = [];
  for (const outcome of outcomes) {
    if (outcome.ok) Object.assign(counts, outcome.counts);
    else failures.push({ type: outcome.type, error: outcome.error });
  }

  // Nothing landed at all: the total failure this action has always reported,
  // revert included.
  if (failures.length === SYNC_DATA_TYPES.length) {
    return abandonRun(
      runId,
      startedAt,
      prevSource,
      describeSyncFailures(failures),
    );
  }

  // ONE run for one click, holding what actually landed. A partial run is
  // recorded as FAILED and names the types it lost: Sync History answering a
  // half-empty sync with a clean tick is how a developer ends up debugging
  // their integration against plans that are hours old.
  await addSyncRun({
    id: runId,
    startedAt,
    finishedAt: nowIso(),
    success: failures.length === 0,
    error: failures.length > 0 ? describeSyncFailures(failures) : null,
    counts,
    kind: "sync",
  });

  // Re-render all dashboard pages so they pick up the synced data
  refreshDashboard({ broadcast: true });

  // The typed verdict matches the recorded one (#523): a partial run is
  // failed in history, so it is failed in the pulse too.
  emitTransfer({
    kind: "sync",
    direction: "inbound",
    outcome: failures.length === 0 ? "ok" : "failed",
  });

  // The data source is NOT reverted here, even though something failed:
  // PayPal was reached and rows were written, so going back to the emulator
  // would hide the data this run just landed behind the sample set.
  return failures.length > 0
    ? { success: true, counts, failures }
    : { success: true, counts };
}

/**
 * Sync a single data type. Useful when only one section needs refreshing.
 */
export async function syncDataType(type: SyncDataType): Promise<SyncResult> {
  await assertLocalRequest("data sync");
  const frozen = refuseInSnapshot("Syncing");
  if (frozen) return frozen;
  const runId = `run-${Date.now()}`;
  const startedAt = nowIso();

  // Offline pinned by the operator → just refresh the offline samples. No
  // stored profile refuses instead, and asking for samples by name is
  // reloadSamples()'s job, not this one — both for the reasons spelled out in
  // syncAll.
  if (pinnedOfflineByEnv()) {
    await seedOfflineData();
    refreshDashboard({ broadcast: true });
    emitTransfer({ kind: "sync", direction: "inbound", outcome: "ok" });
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
    // Checked BEFORE the token: a bad value crossing the type boundary (an
    // MCP call, a stale client bundle) must not reach PayPal, and it must not
    // fall through the lookup and strand the data source in "real" — throwing
    // hands it to the catch below, which reverts.
    if (!SYNC_DATA_TYPES.includes(type)) {
      throw new Error(`Unknown sync type: ${String(type)}`);
    }

    const counts = await PULL[type](await getPayPalToken());
    await addSyncRun({
      id: runId,
      startedAt,
      finishedAt: nowIso(),
      success: true,
      error: null,
      counts,
      kind: "sync",
    });
    refreshDashboard({ paths: REFRESH_PATHS[type], broadcast: true });
    emitTransfer({ kind: "sync", direction: "inbound", outcome: "ok" });
    return { success: true, counts };
  } catch (err) {
    const error = thrownMessage(`sync ${type}`, err, SYNC_NEXT_STEP);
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
    emitTransfer({ kind: "sync", direction: "inbound", outcome: "failed" });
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
  await assertLocalRequest("sample reload");
  const frozen = refuseInSnapshot("Reloading samples");
  if (frozen) return frozen;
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
  emitTransfer({ kind: "sync", direction: "inbound", outcome: "ok" });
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
  await assertLocalRequest("mode switch");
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
 *
 * It is also how the sandbox snapshot is left (#292): "Go back online" is
 * this action, so leaving is one click and, like every switch here, syncs
 * nothing. The next sync is the developer's move.
 */
export async function switchToSandbox(): Promise<SyncResult> {
  await assertLocalRequest("mode switch");
  if (pinnedOfflineByEnv()) return fail(OFFLINE_PIN_HINT);
  if (!hasStoredCredentials()) return fail(NO_SANDBOX_CREDENTIALS_MESSAGE);
  await setDataSource("real");
  refreshDashboard({ broadcast: true });
  return { success: true };
}

/**
 * Enter the sandbox snapshot (#292): show the active sandbox app's
 * last-synced data and make no network calls until the developer leaves.
 *
 * Only the data source changes, to "snapshot", which reads the same
 * `sandbox.<profileId>.db` as "real" (lib/state-store.ts envForDataSource),
 * so entering is as non-destructive as every other switch here. What the
 * state refuses is decided per call: lib/paypal-http.ts refuses every PayPal
 * call, and each mutating Server Action refuses with `refuseInSnapshot`.
 *
 * Refused while anything is still talking to PayPal: the tunnel holds a
 * webhook registered there and the poller asks it for events every few
 * seconds, and stopping either one is the developer's call, not a side
 * effect of this one. Refused with nothing synced too, because a snapshot of
 * nothing would read as "this app has no data" rather than "Studio never
 * fetched it". Both checks name what to do first.
 */
export async function enterSandboxSnapshot(): Promise<ActionResult> {
  await assertLocalRequest("mode switch");
  if (pinnedOfflineByEnv()) return fail(OFFLINE_PIN_HINT);
  const profileId = activeProfileIdSync();
  if (!profileId) return fail(NO_SANDBOX_CREDENTIALS_MESSAGE);

  const tunnel = getTunnelState();
  if (tunnel.active || tunnel.reconnecting) {
    return fail(
      `The webhook tunnel is running, and it keeps a webhook registered at ` +
        `PayPal. Stop the tunnel in the header first, then open the ` +
        `${SNAPSHOT_LABEL.toLowerCase()}.`,
    );
  }
  if (getPollerState().active) {
    return fail(
      `Studio is polling PayPal for webhook events. Stop polling in the ` +
        `header first, then open the ${SNAPSHOT_LABEL.toLowerCase()}.`,
    );
  }

  const env = { sandbox: profileId };
  if (!envDbExists(env) || !(await withDbEnv(env, () => hasSynced()))) {
    return fail(
      `Nothing has been synced for this sandbox app yet, so there is no ` +
        `snapshot to browse. Click ${SYNC_SANDBOX_ACTION} while you are ` +
        `online first.`,
    );
  }

  await setDataSource("snapshot");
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
  await assertLocalRequest("sync setting");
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
  await assertLocalRequest("sync setting");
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
