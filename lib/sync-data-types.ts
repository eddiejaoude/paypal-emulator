/**
 * The four data types a sync writes, in the order they are written.
 *
 * A zero-dependency leaf (no `@/` imports, no db, no Next internals) so the two
 * places that cannot share a heavy module can still share ONE list: the MCP
 * tool registry (lib/mcp/tools.ts must stay loadable without a database — see
 * the eslint allowlist) and lib/sync-store.ts (which pulls in lib/db). Adding a
 * fifth type here updates the `SyncDataType` union, the `sync` tool's enum, the
 * seed's sync_meta rows, and the logs table at once — none can drift.
 */
export const SYNC_DATA_TYPES = [
  "transactions",
  "plans",
  "webhook_endpoints",
  "webhook_events",
] as const;

export type SyncDataType = (typeof SYNC_DATA_TYPES)[number];

/** Sentence-case labels shared by every per-type sync control and result. */
export const SYNC_DATA_TYPE_LABEL: Record<SyncDataType, string> = {
  transactions: "Transactions",
  plans: "Subscription plans",
  webhook_endpoints: "Webhook endpoints",
  webhook_events: "Webhook deliveries (PayPal-side)",
};

/**
 * One data type a sync attempted and lost, carrying PayPal's own reason.
 *
 * Lives beside the type union rather than in the action that produces it: a
 * full sync attempts all four types independently, so its result, the copy
 * that reports it and the run it records all pass this shape around, and two
 * of those three are client-side.
 */
export interface SyncTypeFailure {
  type: SyncDataType;
  error: string;
}

/**
 * Who started a sync run: a person or an agent asking for one (`manual`), or
 * PayPal Emulator on its own (`auto`) — a tab returning to view, a relay that just
 * started, the offline seed healing an empty store. Recorded on every run so
 * Sync History does not read scheduled activity as the developer pressing
 * Sync over and over (#334).
 */
export const SYNC_TRIGGERS = ["manual", "auto"] as const;

export type SyncTrigger = (typeof SYNC_TRIGGERS)[number];

/** The word each trigger is shown as, wherever a run is listed. */
export const SYNC_TRIGGER_LABEL: Record<SyncTrigger, string> = {
  manual: "Manual",
  auto: "Automatic",
};

/**
 * The types a tab returning to view refreshes on its own when they are due.
 *
 * Only these two, because only these two can change without PayPal Emulator hearing
 * about it AND come back fresh from a sync (#334):
 *
 *   transactions      no: PayPal publishes to Transaction Search on up to a
 *                     three hour lag, so asking sooner returns nothing new;
 *                     a verified capture event confirms the payment instead.
 *   webhook_events    no: in poll mode the count is itself a PayPal call a
 *                     PayPal poll would cause, and it stores no rows.
 *   plans             yes: PayPal Emulator subscribes to no BILLING.PLAN.* event.
 *   webhook_endpoints yes: PayPal publishes no event for an endpoint change.
 */
export const RESUME_SYNC_TYPES = [
  "plans",
  "webhook_endpoints",
] as const satisfies readonly SyncDataType[];

export type ResumeSyncType = (typeof RESUME_SYNC_TYPES)[number];

/**
 * How old a resume type's last sync may get before a returning tab refreshes
 * it. Five minutes: long enough that switching between tabs does not call
 * PayPal each time, short enough that the chip never ages these two types to
 * amber (one hour, lib/sync-status.ts) while someone is looking at PayPal Emulator.
 * PAYPAL_EMULATOR_RESUME_SYNC_DUE_MS overrides it, which is how a test proves the
 * behavior without a five minute wait.
 */
export const DEFAULT_RESUME_SYNC_DUE_MS = 5 * 60 * 1000;

/**
 * The resume types due at `now`: synced before, and last synced `dueMs` or
 * longer ago. One function for the tab that decides whether to ask and the
 * server that decides whether to act, so the two cannot disagree about what
 * "due" means.
 *
 * A type that has NEVER synced is not due. Keeping data fresh is this
 * feature; fetching it for the first time is the developer's call (the
 * Sync button, or the first sync a switch to the sandbox runs), so PayPal Emulator
 * does not start calling PayPal on its own the moment a profile is saved.
 */
export function dueResumeTypes(
  meta: ReadonlyArray<{ dataType: SyncDataType; lastSynced: string | null }>,
  dueMs: number,
  now: number,
): ResumeSyncType[] {
  return RESUME_SYNC_TYPES.filter((type) => {
    const lastSynced = meta.find((m) => m.dataType === type)?.lastSynced;
    if (!lastSynced) return false;
    const syncedAt = Date.parse(lastSynced);
    return Number.isFinite(syncedAt) && now - syncedAt >= dueMs;
  });
}
