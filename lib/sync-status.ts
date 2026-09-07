/**
 * The sync status the header chip renders — built here rather than inside the
 * route handler so the dashboard layout can pass it to the chip as initial
 * state on the server render (#94).
 *
 * One builder, two callers: `app/dashboard/layout.tsx` for the first paint and
 * `GET /api/studio/sync-status` for the refreshes (the 60s tick and every
 * `paypal:synced` event). A second computation of "how stale is this data"
 * would be a second source of truth for the chip's colour.
 */

import { DEFAULT_SYNC_DAYS, parseSyncDays } from "@/lib/dashboard-metrics";
import { getMode } from "@/lib/env";
import { pinnedOfflineByEnv } from "@/lib/env-flags";
import { storedProfileCount } from "@/lib/state-store";
import { getAllSyncMeta, getConfig } from "@/lib/sync-store";
import type { SyncMeta, SyncDataType } from "@/lib/sync-store";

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
   * The other half: STUDIO_OFFLINE=1, which pins the local emulator whatever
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
}

// Thresholds (same values used in SyncIndicator for consistent colouring)
const STALE_MS = 60 * 60 * 1000; // 1 hour  → green below, orange above
const RED_MS = 24 * 60 * 60 * 1000; // 24 hours → red above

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
    const [meta, syncDaysStr, mode] = await Promise.all([
      getAllSyncMeta(),
      getConfig("sync_days", String(DEFAULT_SYNC_DAYS)),
      getMode(),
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
    };
  }
}

// Re-export SyncDataType so callers can import it alongside the status type
export type { SyncDataType };
