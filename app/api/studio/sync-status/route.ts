import { NextResponse } from "next/server";
import { clientIdFingerprint } from "@/lib/setup-credentials";
import { DEFAULT_SYNC_DAYS, parseSyncDays } from "@/lib/dashboard-metrics";
import type { SyncMeta, SyncDataType } from "@/lib/sync-store";

/**
 * GET /api/studio/sync-status
 *
 * Returns sync metadata for all four data types plus a computed global status.
 * Polled by SyncIndicator every 60 seconds and after any sync operation.
 *
 * Stays as an API Route (not Server Action) because it's called from a
 * client-side setInterval — same reason as the health check endpoint.
 */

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

// Re-export SyncDataType so callers can import it from this module
export type { SyncDataType };

export async function GET(): Promise<NextResponse<SyncStatus>> {
  try {
    const { getAllSyncMeta, getConfig } = await import("@/lib/sync-store");
    const { getMode, hasCredentials, getClientId } = await import("@/lib/env");
    const [meta, syncDaysStr, mode] = await Promise.all([
      getAllSyncMeta(),
      getConfig("sync_days", String(DEFAULT_SYNC_DAYS)),
      getMode(),
    ]);

    return NextResponse.json({
      meta,
      globalStatus: computeGlobalStatus(meta),
      // The window the sync will actually use, not the raw stored string: a
      // stale or junk value used to reach the header chip as "last NaN days".
      syncDays: parseSyncDays(syncDaysStr),
      mode,
      hasCredentials: hasCredentials(),
      clientIdFingerprint: clientIdFingerprint(getClientId()),
    });
  } catch {
    // DB not ready yet (before npm install or first boot) — return safe defaults
    return NextResponse.json({
      meta: [],
      globalStatus: "never",
      syncDays: DEFAULT_SYNC_DAYS,
      mode: "offline",
      hasCredentials: false,
      clientIdFingerprint: null,
    });
  }
}
