"use server";

/**
 * Sync Server Actions — pull real PayPal data into PayPal Emulator's local SQLite store.
 *
 * Called directly from client components (Next.js 14+ Server Actions).
 * revalidatePath() ensures server components re-render with fresh data after sync.
 *
 * Data flow:
 *   SyncIndicator button → syncAll("manual") → PayPal API → SQLite
 *   a tab returning to view → syncDueOnResume() → the same per-type units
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
  getPayPalTokenForProfile,
  fetchPayPalBalances,
  fetchPayPalTransactions,
  fetchPayPalPlans,
  fetchPayPalWebhookEndpoints,
  fetchPayPalWebhookEvents,
  type AccountBalances,
} from "@/lib/paypal-api";
import {
  replacePayments,
  replacePlans,
  replaceWebhookEndpoints,
  setSyncMeta,
  getAllSyncMeta,
  getConfig,
  setConfig,
  getTransactionFilters,
  setTransactionFilters,
  getSyncedPayments,
  getSyncedPlans,
  getSyncedWebhookEndpoints,
  addSyncRun,
  mintSyncRunId,
  hasSynced,
  getDataSource,
  setDataSource,
  SYNC_DATA_TYPES,
  type SyncDataType,
  type SyncRunCounts,
} from "@/lib/sync-store";
import type { TransactionSearchFilters } from "@/lib/transaction-filters";
import {
  dueResumeTypes,
  SYNC_TRIGGERS,
  type ResumeSyncType,
  type SyncTrigger,
  type SyncTypeFailure,
} from "@/lib/sync-data-types";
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
  sandboxSnapshotActive,
} from "@/lib/state-store";
import { envDbExists, withDbEnv } from "@/lib/db";
import { getTunnelState, withTunnelWebhookHandover } from "@/lib/tunnel";
import { getPollerState } from "@/lib/poller";
import { emitTransfer } from "@/lib/event-bus";
import { isPayPalSideFailure } from "@/lib/paypal-http";
import {
  NO_SANDBOX_CREDENTIALS_MESSAGE,
  listProfileSummaries,
} from "@/lib/credential-profiles";
import { DEFAULT_SYNC_DAYS, parseSyncDays } from "@/lib/dashboard-metrics";
import { seedOfflineData, ensureOfflineSeed } from "@/lib/emulator/seed";
import { resumeSyncDueMs } from "@/lib/sync-status";
import { nowIso } from "@/lib/now";
import {
  ALL_SANDBOX_CONCURRENCY,
  classifyComparable,
  comparablePlan,
  comparableTransaction,
  comparableWebhookEndpoint,
  transactionsInComparisonScope,
  type ComparableCollectionResult,
} from "@/lib/sandbox-comparison";
import { scrubPathAware } from "@/lib/scrub";
import type {
  BillingPlan,
  PaymentTransaction,
  StoredPayment,
  WebhookEndpoint,
  WebhookEvent,
} from "@/types";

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
  /**
   * Present when this call started no run of its own: a run covering what it
   * asked for was already in flight for the same sandbox app, so it waited
   * for that one and this is that run's result (#334). A concurrent call the
   * running one does not cover waits for it too, then starts its own run.
   */
  joined?: true;
  /**
   * Present when a failure this run reports was PayPal not answering, or
   * answering with a 5xx (isPayPalSideFailure, lib/paypal-http.ts): the
   * token exchange, or any type a full or partial run lost. A surface that
   * shows the failure links PayPal's sandbox status page on it (#1033), so a
   * developer can tell an outage from their own mistake. Absent for every
   * other failure, the Transaction Search 403 included.
   */
  paypalSideFailure?: true;
}>;

/**
 * What a returning tab's check did: the types it synced, which is empty when
 * nothing was due or PayPal Emulator refused to call PayPal on its own. A failed type
 * is reported the way a full sync reports one.
 */
export type ResumeSyncResult = ActionResult<{
  synced: ResumeSyncType[];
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
 * The trigger a caller passed, as one of the two PayPal Emulator records. A Server
 * Action's arguments cross the network, so a stale bundle or a hand-made POST
 * can send anything; what cannot be read is recorded as `manual`, the
 * trigger every run had before the column existed.
 */
function parseTrigger(value: unknown): SyncTrigger {
  return SYNC_TRIGGERS.find((trigger) => trigger === value) ?? "manual";
}

/** What one unit wrote: the run's counts, and how many rows now differ. */
interface PullResult {
  counts: SyncRunCounts;
  changed: number;
}

type FetchedSyncData = {
  transactions: PaymentTransaction[];
  plans: BillingPlan[];
  webhook_endpoints: WebhookEndpoint[];
  webhook_events: WebhookEvent[];
};

const FETCH_SYNC_DATA = {
  transactions: async (token: string, pinnedSandbox: boolean) => {
    const [days, filters] = await Promise.all([
      getSyncDays(),
      getTransactionFilters(),
    ]);
    return fetchPayPalTransactions(token, days, filters, {
      sandbox: pinnedSandbox,
    });
  },
  plans: (token: string, pinnedSandbox: boolean) =>
    fetchPayPalPlans(token, { sandbox: pinnedSandbox }),
  webhook_endpoints: (token: string, pinnedSandbox: boolean) =>
    fetchPayPalWebhookEndpoints(token, { sandbox: pinnedSandbox }),
  webhook_events: async (token: string, pinnedSandbox: boolean) =>
    fetchPayPalWebhookEvents(token, { sandbox: pinnedSandbox }),
} satisfies {
  [K in SyncDataType]: (
    token: string,
    pinnedSandbox: boolean,
  ) => Promise<FetchedSyncData[K]>;
};

export interface SandboxComparisonResult {
  success: boolean;
  profileId: string;
  checkedAt: string;
  error?: string;
  transactions?: ComparableCollectionResult;
  plans?: ComparableCollectionResult;
  webhookEndpoints?: ComparableCollectionResult;
  balances?: AccountBalances;
  failures?: Array<{
    resource: "transactions" | "plans" | "webhookEndpoints" | "balances";
    error: string;
  }>;
}

export interface SandboxSyncOutcome {
  profileId: string;
  checkedAt: string;
  success: boolean;
  counts?: SyncRunCounts;
  failures?: SyncTypeFailure[];
  error?: string;
}

export type AllSandboxResult<T> = ActionResult<{ outcomes: T[] }>;

function safeProfileError(error: unknown, fallback: string): string {
  const message =
    error instanceof Error && error.message ? error.message : fallback;
  return scrubPathAware(message);
}

async function storedProfileId(value: unknown): Promise<string | null> {
  if (typeof value !== "string") return null;
  const profiles = await listProfileSummaries();
  return profiles.some((profile) => profile.id === value) ? value : null;
}

async function localComparableData(profileId: string): Promise<{
  transactions: PaymentTransaction[];
  plans: BillingPlan[];
  endpoints: WebhookEndpoint[];
}> {
  if (!envDbExists({ sandbox: profileId })) {
    return { transactions: [], plans: [], endpoints: [] };
  }
  return withDbEnv({ sandbox: profileId }, async () => {
    const [payments, plans, endpoints] = await Promise.all([
      getSyncedPayments(),
      getSyncedPlans(),
      getSyncedWebhookEndpoints(),
    ]);
    return {
      transactions: payments.filter(
        (payment): payment is StoredPayment & PaymentTransaction =>
          payment.kind === "transaction" && payment.source === "reporting",
      ),
      plans,
      endpoints,
    };
  });
}

async function compareStoredProfile(
  profileId: string,
): Promise<SandboxComparisonResult> {
  const checkedAt = nowIso();
  try {
    const [token, local, days, filters] = await Promise.all([
      getPayPalTokenForProfile(profileId),
      localComparableData(profileId),
      getSyncDays(),
      getTransactionFilters(),
    ]);
    const settled = await Promise.allSettled([
      fetchPayPalTransactions(token, days, filters, { sandbox: true }),
      fetchPayPalPlans(token, { sandbox: true }),
      fetchPayPalWebhookEndpoints(token, { sandbox: true }),
      fetchPayPalBalances(token, { sandbox: true }),
    ] as const);
    const resourceCount = settled.length;
    const failures: NonNullable<SandboxComparisonResult["failures"]> = [];
    const failed = (
      resource: NonNullable<
        SandboxComparisonResult["failures"]
      >[number]["resource"],
      reason: unknown,
    ) => {
      failures.push({
        resource,
        error: safeProfileError(
          reason,
          `PayPal Emulator could not check ${resource}.`,
        ),
      });
    };
    const transactions = settled[0];
    const plans = settled[1];
    const endpoints = settled[2];
    const balances = settled[3];
    if (transactions.status === "rejected")
      failed("transactions", transactions.reason);
    if (plans.status === "rejected") failed("plans", plans.reason);
    if (endpoints.status === "rejected")
      failed("webhookEndpoints", endpoints.reason);
    if (balances.status === "rejected") failed("balances", balances.reason);
    const localTransactions = transactionsInComparisonScope(
      local.transactions,
      {
        days,
        filters,
        checkedAt,
      },
    );
    return {
      success: failures.length < resourceCount,
      profileId,
      checkedAt,
      ...(transactions.status === "fulfilled" && {
        transactions: classifyComparable(
          localTransactions.map(comparableTransaction),
          transactions.value.map(comparableTransaction),
        ),
      }),
      ...(plans.status === "fulfilled" && {
        plans: classifyComparable(
          local.plans.map(comparablePlan),
          plans.value.map(comparablePlan),
        ),
      }),
      ...(endpoints.status === "fulfilled" && {
        webhookEndpoints: classifyComparable(
          local.endpoints.map(comparableWebhookEndpoint),
          endpoints.value.map(comparableWebhookEndpoint),
        ),
      }),
      ...(balances.status === "fulfilled" && { balances: balances.value }),
      ...(failures.length > 0 && { failures }),
      ...(failures.length === resourceCount && {
        error: "Every PayPal comparison failed.",
      }),
    };
  } catch (error) {
    return {
      success: false,
      profileId,
      checkedAt,
      error: safeProfileError(
        error,
        "PayPal Emulator could not check this sandbox.",
      ),
    };
  }
}

async function syncStoredProfile(
  profileId: string,
  scope: "all" | SyncDataType,
): Promise<SandboxSyncOutcome> {
  const checkedAt = nowIso();
  const run: RunRecord = {
    id: mintSyncRunId("run"),
    startedAt: checkedAt,
    trigger: "manual",
  };
  return withDbEnv({ sandbox: profileId }, async () => {
    try {
      const token = await getPayPalTokenForProfile(profileId);
      const types = scope === "all" ? SYNC_DATA_TYPES : [scope];
      const outcomes: PullOutcome[] = [];
      for (const type of types) {
        try {
          outcomes.push({
            ok: true,
            type,
            ...(await pullDataType(type, token, true)),
          });
        } catch (error) {
          outcomes.push({
            ok: false,
            type,
            error: safeProfileError(
              error,
              `PayPal Emulator could not sync ${type}.`,
            ),
          });
        }
      }
      const counts: SyncRunCounts = {};
      const failures: SyncTypeFailure[] = [];
      let changed = 0;
      for (const outcome of outcomes) {
        if (outcome.ok) {
          Object.assign(counts, outcome.counts);
          changed += outcome.changed;
        } else {
          failures.push({ type: outcome.type, error: outcome.error });
        }
      }
      await addSyncRun({
        ...run,
        finishedAt: nowIso(),
        success: failures.length === 0,
        error: failures.length > 0 ? describeSyncFailures(failures) : null,
        counts,
        kind: "sync",
      });
      const active = activeProfileIdSync() === profileId;
      refreshAfterRun(
        "manual",
        changed,
        scope === "all"
          ? ["/dashboard/sandboxes"]
          : [...REFRESH_PATHS[scope], "/dashboard/sandboxes"],
        active,
      );
      emitTransfer({
        kind: "sync",
        direction: "inbound",
        outcome: failures.length === 0 ? "ok" : "failed",
      });
      return {
        profileId,
        checkedAt,
        success: failures.length < types.length,
        counts,
        ...(failures.length > 0 && { failures }),
        ...(failures.length === types.length && {
          error: describeSyncFailures(failures),
        }),
      };
    } catch (error) {
      const message = safeProfileError(
        error,
        "PayPal Emulator could not sync this sandbox.",
      );
      await addSyncRun({
        ...run,
        finishedAt: nowIso(),
        success: false,
        error: message,
        counts: {},
        kind: "sync",
      }).catch(() => undefined);
      return { profileId, checkedAt, success: false, error: message };
    }
  });
}

async function boundedProfiles<T>(
  profileIds: readonly string[],
  run: (profileId: string) => Promise<T>,
): Promise<T[]> {
  const outcomes: T[] = [];
  for (
    let offset = 0;
    offset < profileIds.length;
    offset += ALL_SANDBOX_CONCURRENCY
  ) {
    const batch = profileIds.slice(offset, offset + ALL_SANDBOX_CONCURRENCY);
    outcomes.push(...(await Promise.all(batch.map(run))));
  }
  return outcomes;
}

export async function checkSandboxProfile(
  profileId: string,
): Promise<SandboxComparisonResult> {
  await assertLocalRequest("sandbox comparison");
  const frozen = refuseInSnapshot("Checking PayPal");
  if (frozen || pinnedOfflineByEnv()) {
    return {
      success: false,
      profileId: typeof profileId === "string" ? profileId : "",
      checkedAt: nowIso(),
      error: frozen?.error ?? OFFLINE_PIN_HINT,
    };
  }
  const stored = await storedProfileId(profileId);
  return stored
    ? compareStoredProfile(stored)
    : {
        success: false,
        profileId: typeof profileId === "string" ? profileId : "",
        checkedAt: nowIso(),
        error: "Choose a stored sandbox profile to check.",
      };
}

export async function checkAllSandboxProfiles(): Promise<
  AllSandboxResult<SandboxComparisonResult>
> {
  await assertLocalRequest("sandbox comparison");
  const frozen = refuseInSnapshot("Checking PayPal");
  if (frozen) return { ...frozen, outcomes: [] };
  if (pinnedOfflineByEnv()) {
    return { success: false, error: OFFLINE_PIN_HINT, outcomes: [] };
  }
  const profileIds = (await listProfileSummaries()).map(
    (profile) => profile.id,
  );
  return {
    success: true,
    outcomes: await boundedProfiles(profileIds, compareStoredProfile),
  };
}

export async function syncSandboxProfile(
  profileId: string,
  scope: "all" | SyncDataType = "all",
): Promise<SandboxSyncOutcome> {
  await assertLocalRequest("sandbox sync");
  const frozen = refuseInSnapshot("Syncing a sandbox");
  if (frozen || pinnedOfflineByEnv()) {
    return {
      profileId: typeof profileId === "string" ? profileId : "",
      checkedAt: nowIso(),
      success: false,
      error: frozen?.error ?? OFFLINE_PIN_HINT,
    };
  }
  const stored = await storedProfileId(profileId);
  if (!stored || (scope !== "all" && !SYNC_DATA_TYPES.includes(scope))) {
    return {
      profileId: typeof profileId === "string" ? profileId : "",
      checkedAt: nowIso(),
      success: false,
      error: "Choose a stored sandbox profile and supported data type to sync.",
    };
  }
  const result = await singleFlight(stored, scope, async () => {
    const started = await syncStoredProfile(stored, scope);
    return {
      success: started.success,
      ...(started.counts && { counts: started.counts }),
      ...(started.failures && { failures: started.failures }),
      ...(started.error && { error: started.error }),
    };
  });
  return {
    profileId: stored,
    checkedAt: nowIso(),
    success: result.success,
    ...(result.counts && { counts: result.counts }),
    ...(result.failures && { failures: result.failures }),
    ...(result.error && { error: result.error }),
  };
}

export async function syncAllSandboxProfiles(): Promise<
  AllSandboxResult<SandboxSyncOutcome>
> {
  await assertLocalRequest("sandbox sync");
  const frozen = refuseInSnapshot("Syncing sandboxes");
  if (frozen) return { ...frozen, outcomes: [] };
  if (pinnedOfflineByEnv()) {
    return { success: false, error: OFFLINE_PIN_HINT, outcomes: [] };
  }
  const profileIds = (await listProfileSummaries()).map(
    (profile) => profile.id,
  );
  return {
    success: true,
    outcomes: await boundedProfiles(profileIds, async (profileId) => {
      let outcome: SandboxSyncOutcome | null = null;
      const result = await singleFlight(profileId, "all", async () => {
        outcome = await syncStoredProfile(profileId, "all");
        return {
          success: outcome.success,
          ...(outcome.counts && { counts: outcome.counts }),
          ...(outcome.failures && { failures: outcome.failures }),
          ...(outcome.error && { error: outcome.error }),
        };
      });
      return (
        outcome ?? {
          profileId,
          checkedAt: nowIso(),
          success: result.success,
          ...(result.counts && { counts: result.counts }),
          ...(result.failures && { failures: result.failures }),
          ...(result.error && { error: result.error }),
        }
      );
    }),
  };
}

async function pullDataType(
  type: SyncDataType,
  token: string,
  pinnedSandbox = false,
): Promise<PullResult> {
  switch (type) {
    case "transactions": {
      const items = await FETCH_SYNC_DATA.transactions(token, pinnedSandbox);
      const { removed, changed } = await replacePayments(items, "reporting", [
        "reporting",
      ]);
      await setSyncMeta("transactions", items.length);
      return {
        counts: {
          transactions: items.length,
          ...(removed > 0 && { removed }),
        },
        changed,
      };
    }
    case "plans": {
      const items = await FETCH_SYNC_DATA.plans(token, pinnedSandbox);
      const { changed } = await replacePlans(items);
      await setSyncMeta("plans", items.length);
      return { counts: { plans: items.length }, changed };
    }
    case "webhook_endpoints": {
      const items = await FETCH_SYNC_DATA.webhook_endpoints(
        token,
        pinnedSandbox,
      );
      const { changed } = await replaceWebhookEndpoints(items);
      await setSyncMeta("webhook_endpoints", items.length);
      return { counts: { webhook_endpoints: items.length }, changed };
    }
    case "webhook_events": {
      const items = await FETCH_SYNC_DATA.webhook_events(token, pinnedSandbox);
      await setSyncMeta("webhook_events", items.length);
      return { counts: { webhook_events: items.length }, changed: 0 };
    }
  }
}

/** The pages one type's rows appear on, revalidated after a per-type sync. */
const REFRESH_PATHS: Record<SyncDataType, string[]> = {
  transactions: ["/dashboard/payments", "/dashboard"],
  plans: ["/dashboard/subscriptions", "/dashboard"],
  webhook_endpoints: ["/dashboard/webhooks"],
  // Nothing renders PayPal-side deliveries (their count reaches the sync
  // menu through that menu's own fetch), so the run row on Sync History is
  // the one thing on screen this sync changes. Without a path a manual run
  // revalidates nothing and the tab it was pressed from never shows it.
  webhook_events: ["/dashboard/logs"],
};

/**
 * Re-render after a run: the acting tab whenever someone pressed something,
 * the other tabs only when a row changed.
 *
 * `refreshDashboard` does two jobs. Its revalidation re-renders the tab the
 * Server Action was invoked from, which is how a manual run that found
 * nothing new still appears in Sync History with its Total syncs, Last
 * synced and per-type times moved; skipping it left the page the developer
 * pressed Sync on stale. Its broadcast becomes a `router.refresh()` in every
 * OTHER open tab (components/layout/header/index.tsx), and a refresh while
 * someone is typing is how a half-entered sandbox secret gets discarded
 * (#274). A run whose units changed no row gives the other tabs nothing to
 * show, so it broadcasts nothing, and one that did broadcasts exactly once
 * (#334). An automatic run (a returning tab's resume) that changed nothing
 * stays fully silent: nobody pressed anything, and its chip re-reads the
 * status after the action returns.
 */
function refreshAfterRun(
  trigger: SyncTrigger,
  changed: number,
  paths?: string[],
  allowBroadcast = true,
): void {
  const broadcast = allowBroadcast && changed > 0;
  if (trigger === "auto" && !broadcast) return;
  refreshDashboard({ ...(paths && { paths }), broadcast });
}

/** One unit's outcome, kept attached to the type it belongs to. */
type PullOutcome =
  | ({ ok: true; type: SyncDataType } & PullResult)
  | { ok: false; type: SyncDataType; error: string };

/**
 * {@link attemptPull}'s outcome: a failed one also says whether PayPal's side
 * caused it, read off the error before it is flattened into a sentence. Only
 * `runFullSync` reads it, for `SyncResult.paypalSideFailure`; the stored
 * profile sync keeps the plain {@link PullOutcome}, because nothing it
 * reports carries the flag.
 */
type AttemptedPull =
  | Extract<PullOutcome, { ok: true }>
  | (Extract<PullOutcome, { ok: false }> & { paypalSide: boolean });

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
): Promise<AttemptedPull> {
  try {
    return { ok: true, type, ...(await pullDataType(type, token)) };
  } catch (err) {
    return {
      ok: false,
      type,
      error: err instanceof Error ? err.message : `Could not sync ${type}`,
      paypalSide: isPayPalSideFailure(err),
    };
  }
}

// ─── One sync at a time ──────────────────────────────────────────────────────

/** What a run covers: every type, or one. */
type SyncScope = "all" | SyncDataType;

interface InFlightSync {
  scope: SyncScope;
  result: Promise<SyncResult>;
}

declare global {
  // On globalThis for the same reason as the poller's state (lib/poller.ts):
  // this module is loaded by the Server Action layer AND by the MCP route,
  // and a guard held in module scope would be one guard per copy.
  var __paypalEmulatorSyncsInFlight: Map<string, InFlightSync> | undefined;
}

function syncsInFlight(): Map<string, InFlightSync> {
  globalThis.__paypalEmulatorSyncsInFlight ??= new Map();
  return globalThis.__paypalEmulatorSyncsInFlight;
}

/**
 * Run `start` unless a sync for the same sandbox app is already running.
 *
 * Two tabs, or a click racing the MCP `sync` tool, used to run two syncs at
 * once against one database file, each deleting and rewriting
 * `synced_transactions` under the other (#334). The guard sits here, at the
 * server boundary every caller goes through, rather than in any one client.
 *
 * A second call whose scope the running one covers (the same type, or
 * anything while a full sync runs) JOINS it: it waits and answers with that
 * run's result, marked `joined`. One the running scope does not cover (a
 * full sync while one type is syncing, or a different type) WAITS for that
 * run to finish, whatever its outcome, and then starts its own: joining
 * would report data it never fetched, and refusing would answer a click with
 * an error about a run the developer may never have started (a returning
 * tab's automatic sync, syncDueOnResume).
 *
 * After a wait the slot is checked again rather than taken, because another
 * waiter may have registered first. Each check and its registration happen
 * with no `await` between them, so two calls arriving together cannot both
 * see an empty slot.
 */
async function singleFlight(
  profileId: string,
  scope: SyncScope,
  start: () => Promise<SyncResult>,
): Promise<SyncResult> {
  const inFlight = syncsInFlight();
  for (
    let running = inFlight.get(profileId);
    running;
    running = inFlight.get(profileId)
  ) {
    if (running.scope === "all" || running.scope === scope) {
      return { ...(await running.result), joined: true };
    }
    // Its outcome is its own caller's to report; this call only needs the
    // tables free.
    await Promise.allSettled([running.result]);
  }
  const result = start();
  inFlight.set(profileId, { scope, result });
  try {
    return await result;
  } finally {
    inFlight.delete(profileId);
  }
}

/**
 * The sandbox app a credentialed sync runs as: the active profile. Only
 * called once hasStoredCredentials() said yes, so there always is one; the
 * empty-string key is the honest bucket if that ever stops being true.
 */
function syncProfileId(): string {
  return activeProfileIdSync() ?? "";
}

/**
 * Point every store at `profileId`'s sandbox app, moving the tunnel's PayPal
 * registration with it (#818). Every way out of offline comes through here:
 * `switchToSandbox`, and a sync that pulls real data from the emulator.
 *
 * Offline there is no PayPal to register with, so a tunnel started (or
 * respawned) there holds nothing, and flipping only the data source left it
 * up and registered nowhere: sandbox events never arrived and no error said
 * why. Going online is that profile's app becoming the one PayPal Emulator talks to,
 * so the flip runs as its activation through the handover every profile
 * change uses. With a tunnel up and nothing registered it claims the URL
 * under the profile, adopting an owned endpoint already there; one still
 * held by another profile's app (activated while offline, where no delete
 * could go out) is released as its owner first; one this profile already
 * holds is left alone, and with no tunnel up nothing is sent at all. A
 * refusal lands in the tunnel's `webhookError`, the header's place for it,
 * and never fails the caller: the data source moved either way.
 */
async function goOnline(profileId: string): Promise<void> {
  await withTunnelWebhookHandover({ activating: profileId }, () =>
    setDataSource("real"),
  );
}

// ─── Actions ─────────────────────────────────────────────────────────────────

/**
 * Sync all PayPal data types in parallel, INDEPENDENTLY: every type is
 * attempted, whatever the others do, and whatever landed is written and
 * reported. A manual run re-renders the tab that asked, and every open tab
 * re-renders when anything changed (refreshAfterRun).
 *
 * `trigger` says who asked, and lands on the run in Sync History: `manual`
 * for a person or an agent, `auto` when PayPal Emulator decided to (see
 * lib/sync-data-types.ts).
 */
export async function syncAll(trigger: SyncTrigger): Promise<SyncResult> {
  await assertLocalRequest("data sync");
  const recorded = parseTrigger(trigger);
  const frozen = refuseInSnapshot("Syncing");
  if (frozen) return frozen;

  // Two questions, two answers. Collapsing them is what broke each in turn.
  //
  // The operator pinned offline (PAYPAL_EMULATOR_OFFLINE=1), so there is no real
  // account to reach whatever is stored: "sync" here can only mean refreshing
  // the samples, and webhook deliveries PayPal Emulator received are left alone (see
  // seedOfflineData).
  if (pinnedOfflineByEnv()) {
    await seedOfflineData(recorded);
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

  return singleFlight(syncProfileId(), "all", async () => {
    // Credentials are present. Pulling real data is the exit from mock mode,
    // so flip the source to "real" BEFORE calling PayPal — otherwise
    // getApiBase and getPayPalToken would still resolve to the emulator.
    // Revert on failure so a transient error doesn't strand the developer out
    // of their working samples.
    //
    // Leaving mock is going online, tunnel registration included (goOnline).
    // A sync that is already online only re-asserts the source: it must not
    // re-ask PayPal, on every run, about a registration that failed or is
    // stuck for its own reasons, which `webhookError` already reports.
    const prevSource = await getDataSource();
    if (prevSource === "mock") await goOnline(syncProfileId());
    else await setDataSource("real");

    // The environment is resolved ONCE, here — after the flip, before the
    // token, so the file and the credentials come from the same instant — and
    // the whole run is pinned to it. Every store write underneath calls
    // getDb(), which re-resolved the ACTIVE profile at write time: clicking
    // "Use" on another profile while a sync was in flight ran profile A's
    // `DELETE FROM synced_transactions` + inserts against profile B's file
    // and marked B synced with A's data. `withDbEnv` is AsyncLocalStorage, so
    // the pin holds across every await in the run, the failure record
    // included — that row belongs to the environment the sync was attempted
    // against.
    const env = resolveDbEnv();
    // Stamped here, inside the guard, not at the call: a run that queued
    // behind another would otherwise report the wait as its Duration in Sync
    // History. syncDataType and syncDueOnResume stamp it the same way.
    const run: RunRecord = {
      id: mintSyncRunId("run"),
      startedAt: nowIso(),
      trigger: recorded,
    };
    return withDbEnv(env, () => runFullSync(run, prevSource));
  });
}

/**
 * The identity of one run, fixed once the single-flight guard lets it start
 * (after any wait for another run) and written when it ends.
 */
interface RunRecord {
  id: string;
  startedAt: string;
  trigger: SyncTrigger;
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
  run: RunRecord,
  prevSource: DataSource | null,
  error: string,
  {
    counts = {},
    paypalSide = false,
  }: { counts?: SyncRunCounts; paypalSide?: boolean } = {},
): Promise<SyncResult> {
  await addSyncRun({
    ...run,
    finishedAt: nowIso(),
    success: false,
    error,
    counts,
    kind: "sync",
  }).catch(() => undefined);

  // Nothing was reached — if we came from mock mode, stay offline, so a
  // transient error doesn't strand the developer out of their samples.
  if (prevSource === "mock") await setDataSource("mock");

  // A failed transfer is still a transfer attempt worth painting (#523):
  // nothing refreshed (no broadcast fired), so this typed frame is the only
  // signal open tabs get that the pull died.
  emitTransfer({ kind: "sync", direction: "inbound", outcome: "failed" });

  return paypalSide
    ? { success: false, error, paypalSideFailure: true }
    : { success: false, error };
}

/** The body of {@link syncAll}, pinned to one environment by its caller. */
async function runFullSync(
  run: RunRecord,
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
    return abandonRun(run, prevSource, error, {
      paypalSide: isPayPalSideFailure(err),
    });
  }

  const outcomes = await Promise.all(
    SYNC_DATA_TYPES.map((type) => attemptPull(type, token)),
  );

  const counts: SyncRunCounts = {};
  const failures: SyncTypeFailure[] = [];
  let changed = 0;
  let paypalSide = false;
  for (const outcome of outcomes) {
    if (outcome.ok) {
      Object.assign(counts, outcome.counts);
      changed += outcome.changed;
    } else {
      failures.push({ type: outcome.type, error: outcome.error });
      paypalSide ||= outcome.paypalSide;
    }
  }

  // Nothing landed at all: the total failure this action has always reported,
  // revert included.
  if (failures.length === SYNC_DATA_TYPES.length) {
    return abandonRun(run, prevSource, describeSyncFailures(failures), {
      paypalSide,
    });
  }

  // ONE run for one click, holding what actually landed. A partial run is
  // recorded as FAILED and names the types it lost: Sync History answering a
  // half-empty sync with a clean tick is how a developer ends up debugging
  // their integration against plans that are hours old.
  await addSyncRun({
    ...run,
    finishedAt: nowIso(),
    success: failures.length === 0,
    error: failures.length > 0 ? describeSyncFailures(failures) : null,
    counts,
    kind: "sync",
  });

  refreshAfterRun(run.trigger, changed);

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
  if (failures.length === 0) return { success: true, counts };
  return paypalSide
    ? { success: true, counts, failures, paypalSideFailure: true }
    : { success: true, counts, failures };
}

/**
 * Sync a single data type. Useful when only one section needs refreshing.
 * `trigger` as in {@link syncAll}.
 */
export async function syncDataType(
  type: SyncDataType,
  trigger: SyncTrigger,
): Promise<SyncResult> {
  await assertLocalRequest("data sync");
  const recorded = parseTrigger(trigger);
  const frozen = refuseInSnapshot("Syncing");
  if (frozen) return frozen;

  // Offline pinned by the operator → just refresh the offline samples. No
  // stored profile refuses instead, and asking for samples by name is
  // reloadSamples()'s job, not this one — both for the reasons spelled out in
  // syncAll.
  if (pinnedOfflineByEnv()) {
    await seedOfflineData(recorded);
    refreshDashboard({ broadcast: true });
    emitTransfer({ kind: "sync", direction: "inbound", outcome: "ok" });
    return { success: true, counts: { [type]: 0 } as SyncResult["counts"] };
  }
  if (!hasStoredCredentials()) return fail(NO_SANDBOX_CREDENTIALS_MESSAGE);

  return singleFlight(syncProfileId(), type, async () => {
    // Pulling real data exits mock mode (see syncAll), tunnel registration
    // included. Flip first so the API client resolves to PayPal, not the
    // emulator; revert on failure.
    const prevSource = await getDataSource();
    if (prevSource === "mock") await goOnline(syncProfileId());
    else await setDataSource("real");

    // Pinned to one environment for the whole run, exactly as in syncAll and
    // for the same reason: the token and the file have to be the same
    // profile's.
    const env = resolveDbEnv();
    // Stamped after any wait in the guard, as in syncAll.
    const run: RunRecord = {
      id: mintSyncRunId("run"),
      startedAt: nowIso(),
      trigger: recorded,
    };
    return withDbEnv(env, () => runTypeSync(type, run, prevSource));
  });
}

/** The body of {@link syncDataType}, pinned to one environment by its caller. */
async function runTypeSync(
  type: SyncDataType,
  run: RunRecord,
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

    const { counts, changed } = await pullDataType(
      type,
      await getPayPalToken(),
    );
    await addSyncRun({
      ...run,
      finishedAt: nowIso(),
      success: true,
      error: null,
      counts,
      kind: "sync",
    });
    refreshAfterRun(run.trigger, changed, REFRESH_PATHS[type]);
    emitTransfer({ kind: "sync", direction: "inbound", outcome: "ok" });
    return { success: true, counts };
  } catch (err) {
    // Record first (into the attempted environment's history), then revert.
    // A failed unit wrote nothing and stamped nothing, so the rows it would
    // have replaced are still there and the type still reads as stale.
    return abandonRun(
      run,
      prevSource,
      thrownMessage(`sync ${type}`, err, SYNC_NEXT_STEP),
      { counts: { [type]: 0 }, paypalSide: isPayPalSideFailure(err) },
    );
  }
}

/**
 * Why `type` did not sync in `result`, or null when it did. A joined result
 * can be a full sync's, which succeeds as a whole while naming this very
 * type in its `failures`, so `success` alone would claim a type it lost.
 */
function typeSyncError(result: SyncResult, type: SyncDataType): string | null {
  const failure = result.failures?.find((f) => f.type === type);
  if (failure) return failure.error;
  return result.success ? null : (result.error ?? SYNC_NEXT_STEP);
}

/**
 * What a resume type answers when the sandbox app or the API target moved
 * while it waited in the guard: it ran nothing, and the resume stops there.
 */
const RESUME_TARGET_MOVED =
  "Nothing synced: the sandbox app or the API target changed while this " +
  "automatic sync waited for another run.";

/**
 * Whether PayPal Emulator has no business calling PayPal on its own right now: the
 * emulator is answering (by choice or by PAYPAL_EMULATOR_OFFLINE=1), no sandbox
 * profile is stored, or the sandbox snapshot (#292) refuses every sync.
 */
async function resumeRefused(): Promise<boolean> {
  return (
    pinnedOfflineByEnv() ||
    sandboxSnapshotActive() ||
    !hasStoredCredentials() ||
    (await isOffline())
  );
}

/**
 * Refresh the types that are due, because a tab came back into view.
 *
 * The header chip calls this on `visibilitychange` to visible (and once when
 * it mounts visible) instead of running a timer: a hidden tab makes no
 * PayPal call at all, and nothing ticks while nobody is looking (#334). Only
 * RESUME_SYNC_TYPES are ever synced here; lib/sync-data-types.ts says why
 * transactions and webhook_events are not.
 *
 * Due-ness is decided HERE, from the stored timestamps, not from whatever the
 * tab last read. That is what makes a resume sync a type once rather than
 * once per tab: the second tab to come back finds it fresh and does nothing,
 * and one arriving while the first is still running joins it through the
 * same single-flight guard every sync goes through. It is decided again
 * before each type, because the wait for the previous one may have been a
 * join on a full sync that refreshed this type too.
 *
 * It refuses, quietly and without a PayPal call, in every case where PayPal Emulator
 * has no business calling PayPal on its own: the emulator is answering
 * (offline by choice or by PAYPAL_EMULATOR_OFFLINE=1) or no sandbox profile is
 * stored. Those are checked again once the guard lets each type start, and
 * a type whose sandbox app is no longer the active one stops the resume.
 * Nothing here flips the data source, since an automatic call must
 * never be the thing that moves PayPal Emulator off the emulator. The sandbox
 * snapshot (#292) refuses it out loud, as it refuses every sync, though the
 * chip does not ask there.
 */
export async function syncDueOnResume(): Promise<ResumeSyncResult> {
  await assertLocalRequest("data sync");
  const frozen = refuseInSnapshot("Syncing");
  if (frozen) return { ...frozen, synced: [] };
  if (await resumeRefused()) return { success: true, synced: [] };

  // The app whose timestamps say what is due, read in the same instant as
  // its id. Each type's run resolves its own file again, after the guard.
  const profileId = syncProfileId();
  const env = resolveDbEnv();
  const dueNow = async () =>
    dueResumeTypes(
      await withDbEnv(env, () => getAllSyncMeta()),
      resumeSyncDueMs(),
      Date.now(),
    );
  const due = await dueNow();
  if (due.length === 0) return { success: true, synced: [] };

  const synced: ResumeSyncType[] = [];
  const failures: SyncTypeFailure[] = [];
  // One after another, not in parallel: the guard holds one run per sandbox
  // app, so a second type started beside the first would only queue behind
  // it.
  for (const [index, type] of due.entries()) {
    if (index > 0 && !(await dueNow()).includes(type)) continue;
    const result = await singleFlight(profileId, type, async () => {
      // Checked again here, after any wait in the guard, and the file is
      // resolved here too, as syncAll and syncDataType resolve theirs. The
      // wait can last a whole running sync, and getPayPalToken and
      // getApiBase resolve the ACTIVE profile and mode when they are called:
      // a Use on another app, or a switch to the emulator, in that window
      // would write that app's (or the samples') answer into this app's file
      // and stamp it fresh. The status the tab acted on belongs to an app
      // PayPal Emulator is no longer pointed at, so nothing more runs.
      if (syncProfileId() !== profileId || (await resumeRefused())) {
        return fail(RESUME_TARGET_MOVED);
      }
      const env = resolveDbEnv();
      return withDbEnv(env, () =>
        runTypeSync(
          type,
          { id: mintSyncRunId("run"), startedAt: nowIso(), trigger: "auto" },
          // Never "mock" here (resumeRefused() said so just now), so a
          // failure has no data source to put back.
          null,
        ),
      );
    });
    // A joined result carries the same sentence, so a second tab's resume
    // stops here too.
    if (result.error === RESUME_TARGET_MOVED) break;
    const error = typeSyncError(result, type);
    if (error === null) synced.push(type);
    else failures.push({ type, error });
  }
  return failures.length > 0
    ? { success: synced.length > 0, synced, failures }
    : { success: true, synced };
}

/**
 * Reseed the offline sample dataset. This is what the header's "Reload
 * samples" button calls.
 *
 * It has to work with ZERO profiles and no PAYPAL_EMULATOR_OFFLINE, because that is
 * exactly the state the wizard's "Start offline instead" produces, and it is
 * the state the button is labelled for. `syncAll()` cannot serve it: that
 * action reseeds only under the environment pin and refuses without a stored
 * profile, so a developer who chose offline pressed a button reading "Reload
 * samples" and got a red "No sandbox credentials" banner while nothing
 * reseeded. The e2e suite could not see it either — every offline test server
 * pins PAYPAL_EMULATOR_OFFLINE=1, which exercises the one branch that did reseed.
 *
 * So neither the pin nor the profile list is consulted here. The resolved
 * MODE is, and it is the only guard: `seedOfflineData()` writes through
 * whichever database the current data source names and records "mock" only
 * afterwards, so running it while PayPal Emulator is pointed at the sandbox would pour
 * sample rows into the active profile's database (`sandbox.<profileId>.db`).
 */
export async function reloadSamples(): Promise<ActionResult> {
  await assertLocalRequest("sample reload");
  const frozen = refuseInSnapshot("Reloading samples");
  if (frozen) return frozen;
  if (!(await isOffline())) {
    return fail(
      `PayPal Emulator is pointed at PayPal's sandbox, so reseeding here would pour ` +
        `sample rows into the active sandbox app's database. Switch to the ` +
        `${MODE_LABEL.offline.toLowerCase()} with ${MODE_CONTROL_LABEL} in ` +
        `the sidebar first.`,
    );
  }
  await seedOfflineData("manual");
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
 * developer running with PAYPAL_EMULATOR_OFFLINE=1 to add credentials they already
 * had. Each refusal now names the thing that actually has to change.
 *
 * It is also how the sandbox snapshot is left (#292): "Go back online" is
 * this action, so leaving is one click and, like every switch here, syncs
 * nothing. The next sync is the developer's move.
 *
 * It does move the tunnel's PayPal registration, though, like every way out
 * of offline (`goOnline`, #818). Here it runs even when PayPal Emulator is already
 * online: pressing "Go back online" with a tunnel up and no webhook is a
 * request to try again, and the switch still succeeds when PayPal refuses.
 */
export async function switchToSandbox(): Promise<SyncResult> {
  await assertLocalRequest("mode switch");
  if (pinnedOfflineByEnv()) return fail(OFFLINE_PIN_HINT);
  const profileId = activeProfileIdSync();
  if (!profileId) return fail(NO_SANDBOX_CREDENTIALS_MESSAGE);
  await goOnline(profileId);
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
 * nothing would read as "this app has no data" rather than "PayPal Emulator never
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
      `PayPal Emulator is polling PayPal for webhook events. Stop polling in the ` +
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
