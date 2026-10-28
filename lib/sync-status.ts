/**
 * The sync status the header chip renders — built here rather than inside the
 * route handler so the dashboard layout can pass it to the chip as initial
 * state on the server render (#94).
 *
 * One builder, two callers: `app/dashboard/layout.tsx` for the first paint and
 * `GET /api/paypal-emulator/sync-status` for the refreshes (the 60s tick and every
 * `paypal:synced` event). A second computation of "how stale is this data"
 * would be a second source of truth for the chip's colour.
 */

import { DEFAULT_SYNC_DAYS, parseSyncDays } from "@/lib/dashboard-metrics";
import { getMode } from "@/lib/env";
import { pinnedOfflineByEnv } from "@/lib/env-flags";
import { fmtDateTimeFull } from "@/lib/format";
import {
  LEAVE_SNAPSHOT_ACTION,
  SNAPSHOT_LABEL,
  SYNC_SANDBOX_ACTION,
} from "@/lib/mode-copy";
import { sandboxSnapshotActive, storedProfileCount } from "@/lib/state-store";
import { getAllSyncMeta, getConfig } from "@/lib/sync-store";
import type { SyncMeta, SyncDataType } from "@/lib/sync-store";
import { DEFAULT_RESUME_SYNC_DUE_MS } from "@/lib/sync-data-types";
import { activeReportingScopeRefused } from "@/lib/paypal-api";

export interface SyncStatus {
  meta: SyncMeta[];
  globalStatus: "never" | "stale" | "recent";
  syncDays: number;
  /** Operating mode — "offline" means the data shown is the local sample set. */
  mode: "offline" | "sandbox";
  /**
   * Whether any sandbox profile is stored — credentials live in profiles now,
   * so this is half of what decides whether leaving the emulator can be
   * offered at all.
   */
  hasProfiles: boolean;
  /**
   * The other half: PAYPAL_EMULATOR_OFFLINE=1, which pins the local emulator whatever
   * is stored.
   *
   * It is in the STATUS because the chip's action is derived from it, and the
   * chip had no way to ask. It guessed from `offline && !hasProfiles`, so a
   * pinned developer WITH a profile stored was offered a button reading "Sync
   * real data" whose click ran `syncAll()` — which, under the pin, reseeds the
   * samples and answers success (app/actions/sync.ts). The promise said
   * PayPal, the action reloaded samples, and nothing on screen disagreed.
   */
  offlinePinned: boolean;
  /**
   * How old a resume type's last sync may get before a returning tab asks
   * for it again (lib/sync-data-types.ts). On the status so the chip and
   * the server read one number, and so a test can shorten both at once.
   */
  resumeDueMs: number;
  /**
   * True in the sandbox snapshot (#292). `mode` stays "sandbox", because the
   * rows are the sandbox app's own; this is what turns the chip's sync
   * buttons into the way back online, since every sync would be refused.
   */
  snapshot: boolean;
  /**
   * PayPal refused a reporting read for the active sandbox app with a token
   * that lacked the reporting scope, and no token minted since has carried
   * it (lib/paypal-api.ts `activeReportingScopeRefused`). What puts
   * MINT_TOKEN_ACTION in the sync menu (#1024). Process-local: a restart
   * starts from a fresh token, so the next refusal sets it again.
   */
  reportingScopeRefused: boolean;
}

// Thresholds (same values used in SyncIndicator for consistent colouring)
const STALE_MS = 60 * 60 * 1000; // 1 hour  → green below, orange above
const RED_MS = 24 * 60 * 60 * 1000; // 24 hours → red above

/**
 * The resume due time: DEFAULT_RESUME_SYNC_DUE_MS, or PAYPAL_EMULATOR_RESUME_SYNC_DUE_MS
 * when that is a whole number of milliseconds, 0 or more. A test seam like
 * PAYPAL_EMULATOR_POLL_INTERVAL_MS: the default is a five minute wait, which no test
 * can afford. Anything else set there is ignored rather than guessed at.
 */
export function resumeSyncDueMs(): number {
  const raw = process.env.PAYPAL_EMULATOR_RESUME_SYNC_DUE_MS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_RESUME_SYNC_DUE_MS;
  return Number(raw);
}

/**
 * The chip's colour, from `last_synced` alone. A type PayPal answered with
 * zero rows is as fresh as any other answer: setSyncMeta in lib/sync-store.ts
 * stamps it either way, and says why (#334).
 */
function computeGlobalStatus(meta: SyncMeta[]): SyncStatus["globalStatus"] {
  const now = Date.now();
  const total = meta.length;
  let neverCount = 0;
  let staleCount = 0;

  for (const m of meta) {
    if (!m.lastSynced) {
      neverCount++;
      continue;
    }
    const age = now - new Date(m.lastSynced).getTime();
    if (age > RED_MS) neverCount++;
    else if (age > STALE_MS) staleCount++;
  }

  // All types unseen → red; some missing or stale → amber; all fresh → green
  if (neverCount === total) return "never";
  if (neverCount > 0) return "stale"; // partial sync
  if (staleCount > 0) return "stale";
  return "recent";
}

/**
 * Reads sync metadata for every data type plus the computed global status.
 *
 * A database that has no tables yet (first boot) answers with the never-synced
 * defaults instead of throwing — the header chip has to render on a machine
 * that has never synced anything.
 */
export async function buildSyncStatus(): Promise<SyncStatus> {
  try {
    const [meta, syncDaysStr, mode, reportingScopeRefused] = await Promise.all([
      getAllSyncMeta(),
      getConfig("sync_days", String(DEFAULT_SYNC_DAYS)),
      getMode(),
      // Reads the stored credentials; a failure there must not turn the
      // chip into the never-synced defaults below. It only hides the offer.
      activeReportingScopeRefused().catch(() => false),
    ]);

    return {
      meta,
      globalStatus: computeGlobalStatus(meta),
      // The window the sync will actually use, not the raw stored string: a
      // stale or junk value used to reach the header chip as "last NaN days".
      syncDays: parseSyncDays(syncDaysStr),
      mode,
      // Synchronous: readState() is mtime-cached, so counting profiles costs
      // no await and cannot race the reads above.
      hasProfiles: storedProfileCount() > 0,
      // Also synchronous — a single process.env read, the same one
      // `envForDataSource` resolves the mode with, so the chip's action and
      // the database file can never disagree about the pin.
      offlinePinned: pinnedOfflineByEnv(),
      resumeDueMs: resumeSyncDueMs(),
      snapshot: sandboxSnapshotActive(),
      reportingScopeRefused,
    };
  } catch {
    return {
      meta: [],
      globalStatus: "never",
      syncDays: DEFAULT_SYNC_DAYS,
      mode: "offline",
      hasProfiles: false,
      // The fallback answers "offline" for the mode, so it must answer the
      // pin honestly too: claiming a pin that is not set would offer
      // "Reload samples" to someone who could actually switch.
      offlinePinned: pinnedOfflineByEnv(),
      resumeDueMs: resumeSyncDueMs(),
      // Not asked again: state.json is one of the reads that may have
      // thrown to get here. The layout's strip reads it on its own, and that
      // strip carries the way out of a snapshot.
      snapshot: false,
      reportingScopeRefused: false,
    };
  }
}

/**
 * Why a page that reads synced data has nothing to show, and what to do next.
 *
 * Three states are answered here, and they used to be one sentence ("Sync
 * your PayPal data to populate this list") that was wrong in two of them:
 *
 *   • the local emulator, where a hint about PayPal is nonsense: `null`, and
 *     the page keeps its own copy about the Test Lab and the sample data.
 *   • PayPal's sandbox with nothing synced into this app's database yet.
 *   • PayPal's sandbox after a sync that finished and returned no rows. This
 *     is the state behind "I completed a purchase in my own app, API Requests
 *     shows the calls, and every other page is empty", and it is invisible
 *     from the row count alone: `sync_meta` stamps `last_synced` even for a
 *     zero-row result (lib/sync-store.ts, setSyncMeta), so "never synced" and
 *     "synced nothing" look identical to every reader. Naming both PayPal
 *     causes is the whole point: Transaction Search is an opt-in feature on
 *     the app (lib/paypal-api.ts translates its 403), and a payment takes a
 *     while to reach PayPal's reporting API.
 *
 * Copy, not markup, so the Payments table, the Customers table and the
 * Activity feed cannot drift into three different explanations of one state.
 */
export async function emptySyncedDataHint(
  type: SyncDataType,
): Promise<string | null> {
  const status = await buildSyncStatus();
  if (status.mode === "offline") return null;

  const row = status.meta.find((m) => m.dataType === type);
  if (!row?.lastSynced) {
    // Names the TYPE, not the app. "Nothing has been synced into this
    // sandbox app yet" is false the moment any other type lands, which a
    // partial sync run does routinely, and it was that wording on the
    // dashboard strip that got reported. All four type names are plural
    // nouns, so one sentence covers every one of them.
    // In the sandbox snapshot (#292) the sync is refused, so the next step
    // is leaving it first.
    return status.snapshot
      ? `No sync stored ${type} for this sandbox app before the ${SNAPSHOT_LABEL.toLowerCase()}. Click ${LEAVE_SNAPSHOT_ACTION}, then ${SYNC_SANDBOX_ACTION} to pull them from your PayPal account.`
      : `No sync has stored ${type} for this sandbox app yet. ${SYNC_SANDBOX_ACTION} pulls them from your PayPal account.`;
  }
  if (row.recordCount > 0) return null;

  const when = fmtDateTimeFull(row.lastSynced);
  const detail =
    type === "transactions"
      ? " Transaction Search has to be enabled for this sandbox app at developer.paypal.com, and a payment can take up to three hours to appear in PayPal's reporting API. An order your own app captures or authorizes through the recording proxy is listed here straight away, marked as one PayPal Emulator observed rather than one PayPal has reported, and it stays out of the Overview figures until the reporting row lands. A create is listed too when your app asked PayPal for the full representation: the minimal create answer carries no amount, so an order created that way is listed when you capture or authorize it."
      : "";
  return `The last sync finished at ${when} and returned nothing.${detail}`;
}

/**
 * What to do first when the Activity feed is empty and no sync has anything
 * to explain: the feed is fed by orders you fire yourself and by a sync, so
 * both surfaces that render it (the Overview panel and the Activity page)
 * name the same first step. Kept beside `emptySyncedDataHint`, which takes
 * precedence wherever it has something sandbox-specific to say, because two
 * copies of one sentence is two sentences waiting to disagree.
 */
export const ACTIVITY_EMPTY_HINT =
  "Fire an order in the Test Lab, or sync your PayPal data.";

// Re-export SyncDataType so callers can import it alongside the status type
export type { SyncDataType };
