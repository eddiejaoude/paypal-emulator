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
import { clientIdFingerprint } from "@/lib/setup-credentials";
import { getMode, hasCredentials, getClientId } from "@/lib/env";
import { getAllSyncMeta, getConfig } from "@/lib/sync-store";
import type { SyncMeta, SyncDataType } from "@/lib/sync-store";

export interface SyncStatus {
  meta: SyncMeta[];
  globalStatus: "never" | "stale" | "recent";
  syncDays: number;
  /** Operating mode — "offline" means the data shown is the local sample set. */
  mode: "offline" | "sandbox" | "live";
  /** Whether PayPal credentials are present (drives the "Sync real data" copy). */
  hasCredentials: boolean;
  /**
   * Fingerprint of the client id this server booted with — length plus a
   * first-six / last-four window, never the id itself. The setup wizard
   * compares it with what was typed so it can tell "Studio picked up your
   * credentials" from "Studio has someone else's".
   */
  clientIdFingerprint: string | null;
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
      hasCredentials: hasCredentials(),
      clientIdFingerprint: clientIdFingerprint(getClientId()),
    };
  } catch {
    return {
      meta: [],
      globalStatus: "never",
      syncDays: DEFAULT_SYNC_DAYS,
      mode: "offline",
      hasCredentials: false,
      clientIdFingerprint: null,
    };
  }
}

// Re-export SyncDataType so callers can import it alongside the status type
export type { SyncDataType };
