"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { syncAll, syncDataType } from "@/app/actions/sync";
import { useOutsideClick } from "@/lib/use-outside-click";
import type { SyncStatus } from "@/app/api/studio/sync-status/route";
import type { SyncDataType } from "@/lib/sync-store";

// ─── Icons ────────────────────────────────────────────────────────────────────

function IconRefresh({ className }: { className?: string }) {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden
      className={className}
    >
      <path
        d="M14 8A6 6 0 1 1 8 2"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M8 2l2.5 2.5L8 7"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconClose() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M3 3l10 10M13 3L3 13"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Human-readable relative time from an ISO timestamp. */
function relativeTime(iso: string | null): string {
  if (!iso) return "Never";
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

const STALE_MS = 60 * 60 * 1000; // 1 hour
const RED_MS = 24 * 60 * 60 * 1000; // 24 hours

function entryStatus(lastSynced: string | null): "never" | "stale" | "recent" {
  if (!lastSynced) return "never";
  const age = Date.now() - new Date(lastSynced).getTime();
  if (age > RED_MS) return "never";
  if (age > STALE_MS) return "stale";
  return "recent";
}

// ─── Config ───────────────────────────────────────────────────────────────────

const TYPE_LABELS: Record<SyncDataType, string> = {
  transactions: "Transactions",
  plans: "Subscription Plans",
  webhook_endpoints: "Webhook Endpoints",
  webhook_events: "Webhook Deliveries (PayPal-side)",
};

const TYPE_SUB: Record<SyncDataType, string> = {
  transactions: "Payments from Transaction Search",
  plans: "Billing plans (subscriber count not available)",
  webhook_endpoints: "Registered PayPal webhook URLs",
  // Honest: sync only checks how many delivery records PayPal lists — the
  // records themselves stay on PayPal and are NOT stored locally.
  webhook_events: "Checked on PayPal at sync — not stored locally",
};

// ─── Component ────────────────────────────────────────────────────────────────

export function SyncIndicator() {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [syncing, setSyncing] = useState<SyncDataType | "all" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // ── Fetch sync status ──────────────────────────────────────────────────────

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/studio/sync-status");
      const data = (await res.json()) as SyncStatus;
      setStatus(data);
    } catch {
      // keep previous state on transient error
    }
  }, []);

  useEffect(() => {
    // `fetchStatus` only calls setState after an `await`, so there is no
    // synchronous state update / cascading render here — this is a standard
    // poll-on-mount, not the anti-pattern the rule targets.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void fetchStatus();
    const id = setInterval(() => void fetchStatus(), 60_000);
    return () => clearInterval(id);
  }, [fetchStatus]);

  // Re-fetch when the tunnel auto-sync fires (dispatched by header.tsx after syncAll)
  useEffect(() => {
    function onSynced() {
      void fetchStatus();
    }
    window.addEventListener("paypal:synced", onSynced);
    return () => window.removeEventListener("paypal:synced", onSynced);
  }, [fetchStatus]);

  // Close dropdown when clicking outside
  useOutsideClick(panelRef, () => setOpen(false));

  // Escape closes the popover and hands focus back to the chip — the same
  // contract the payload drawer and the ⌘K palette already keep. Focus is
  // restored here rather than on every close so an outside click, which has
  // already moved focus somewhere the user chose, is left alone.
  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // ── Sync handlers ──────────────────────────────────────────────────────────

  async function handleSyncAll() {
    setSyncing("all");
    setError(null);
    const result = await syncAll();
    setSyncing(null);
    if (!result.success)
      setError(result.error ?? "Sync failed — check credentials");
    await fetchStatus();
  }

  async function handleSyncType(type: SyncDataType) {
    setSyncing(type);
    setError(null);
    const result = await syncDataType(type);
    setSyncing(null);
    if (!result.success)
      setError(result.error ?? "Sync failed — check credentials");
    await fetchStatus();
  }

  // ── Chip appearance ────────────────────────────────────────────────────────

  const globalStatus = status?.globalStatus ?? "never";

  // Offline = the data on screen is the local sample set, not real synced data.
  // It gets its own distinct (non-green) treatment so it's never mistaken for
  // a fresh sync of real data.
  const offline = status?.mode === "offline";
  const hasCreds = status?.hasCredentials ?? false;

  const chipStyles: Record<string, string> = {
    mock: "border-violet-800/60 bg-violet-950/40 text-violet-300 hover:bg-violet-900/40",
    never: "border-red-900/50 bg-red-950/20 text-red-400 hover:bg-red-950/30",
    stale:
      "border-amber-900/50 bg-amber-950/20 text-amber-400 hover:bg-amber-950/30",
    recent:
      "border-green-800 bg-green-950/40 text-green-400 hover:bg-green-900/30",
  };

  const chipState = offline ? "mock" : globalStatus;

  // Find the most recent sync timestamp across all types for the chip label
  const mostRecent =
    status?.meta
      .filter((m) => m.lastSynced !== null)
      .sort(
        (a, b) =>
          new Date(b.lastSynced!).getTime() - new Date(a.lastSynced!).getTime(),
      )[0]?.lastSynced ?? null;

  // In offline mode the full-sync action either pulls real data (credentials
  // present) or just reloads the samples.
  const offlineActionLabel = hasCreds ? "Sync real data" : "Reload samples";

  const chipLabel =
    syncing === "all"
      ? "Syncing…"
      : offline
        ? "Mock data"
        : globalStatus === "never"
          ? "Sync"
          : relativeTime(mostRecent);

  // ── Dot colours for per-type rows ──────────────────────────────────────────
  const dotColor: Record<string, string> = {
    never: "bg-red-500",
    stale: "bg-amber-500",
    recent: "bg-green-500",
  };

  return (
    <div className="relative" ref={panelRef}>
      {/* ── Chip ─────────────────────────────────────────────────────────── */}
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        disabled={syncing === "all"}
        title={
          offline
            ? "Showing local sample data (offline mode) — click to manage"
            : globalStatus === "never"
              ? "Data not synced — click to sync with PayPal"
              : globalStatus === "stale"
                ? "Some data types not synced or stale — click to manage"
                : `All data synced recently · click to manage`
        }
        className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-all ${chipStyles[chipState]} disabled:cursor-wait disabled:opacity-70`}
      >
        <IconRefresh
          className={syncing === "all" ? "animate-spin" : undefined}
        />
        {chipLabel}
      </button>

      {/* ── Dropdown panel ───────────────────────────────────────────────── */}
      {open && (
        <div className="absolute right-0 top-full z-50 mt-2 w-[340px] rounded-lg border border-zinc-700 bg-zinc-900 shadow-2xl">
          {/* Header */}
          <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
            <p className="text-xs font-semibold text-zinc-200">PayPal Sync</p>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Close sync details"
              className="text-zinc-500 hover:text-zinc-400"
            >
              <IconClose />
            </button>
          </div>

          {/* Sync all row */}
          <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
            <div>
              <p className="text-xs text-zinc-400">
                {offline ? "Data source" : "Last full sync"}
              </p>
              <p className="mt-0.5 text-sm font-medium text-zinc-200">
                {offline ? "Sample data" : relativeTime(mostRecent)}
              </p>
            </div>
            <button
              type="button"
              onClick={handleSyncAll}
              disabled={!!syncing}
              title={
                offline && hasCreds
                  ? "Pull your real PayPal data and leave offline mode"
                  : offline
                    ? "Reload the offline sample dataset"
                    : "Sync all data from PayPal"
              }
              className={`flex items-center gap-1.5 rounded border px-3 py-1.5 text-xs font-medium transition-colors disabled:cursor-wait disabled:opacity-50 ${
                offline && hasCreds
                  ? "border-green-800/60 bg-green-950/40 text-green-400 hover:bg-green-900/40"
                  : "border-blue-800/60 bg-blue-950/40 text-blue-400 hover:bg-blue-900/40"
              }`}
            >
              <IconRefresh
                className={syncing === "all" ? "animate-spin" : undefined}
              />
              {syncing === "all"
                ? "Syncing…"
                : offline
                  ? offlineActionLabel
                  : "Sync all"}
            </button>
          </div>

          {/* Per-type rows */}
          <div className="divide-y divide-zinc-800/60">
            {(status?.meta ?? []).map((m) => {
              const es = entryStatus(m.lastSynced);
              const isSyncingThis = syncing === m.dataType;
              return (
                <div
                  key={m.dataType}
                  className="flex items-center justify-between px-4 py-2.5"
                >
                  <div className="flex min-w-0 items-start gap-2.5">
                    <span
                      className={`mt-1 h-1.5 w-1.5 flex-shrink-0 rounded-full ${
                        offline ? "bg-violet-400" : dotColor[es]
                      }`}
                    />
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-zinc-300">
                        {TYPE_LABELS[m.dataType]}
                      </p>
                      <p className="text-[10px] text-zinc-400 truncate">
                        {m.recordCount > 0
                          ? m.dataType === "webhook_events"
                            ? `${m.recordCount} on PayPal · `
                            : `${m.recordCount} records · `
                          : ""}
                        {offline ? "Sample data" : relativeTime(m.lastSynced)}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleSyncType(m.dataType)}
                    disabled={!!syncing || offline}
                    title={
                      offline
                        ? "Per-type sync is disabled in offline mode"
                        : TYPE_SUB[m.dataType]
                    }
                    className="ml-3 flex-shrink-0 rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-[10px] font-medium text-zinc-400 transition-colors hover:border-zinc-600 hover:text-zinc-200 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {isSyncingThis ? "…" : "Sync"}
                  </button>
                </div>
              );
            })}
          </div>

          {/* Footer */}
          <div className="flex items-center justify-between border-t border-zinc-800 px-4 py-2.5">
            <div className="flex items-center gap-1 text-[10px] text-zinc-400">
              <svg
                width="9"
                height="9"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden
              >
                <circle
                  cx="8"
                  cy="8"
                  r="6"
                  stroke="currentColor"
                  strokeWidth="1.5"
                />
                <path
                  d="M8 5v3.5l2 1.5"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
              Window: last {status?.syncDays ?? 7} days
            </div>
            <Link
              href="/dashboard/settings"
              className="text-[10px] text-zinc-400 transition-colors hover:text-zinc-300"
              onClick={() => setOpen(false)}
            >
              Settings →
            </Link>
          </div>

          {/* Error message — readable size; raw API text stays available but
              scrolls instead of flooding the dropdown */}
          {error && (
            <div className="border-t border-red-900/40 bg-red-950/20 px-4 py-2.5">
              <p className="max-h-32 overflow-y-auto break-words text-xs leading-relaxed text-red-400">
                {error}
              </p>
              <button
                type="button"
                onClick={() => setError(null)}
                className="mt-1.5 text-xs text-red-500 underline hover:text-red-400"
              >
                Dismiss
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
