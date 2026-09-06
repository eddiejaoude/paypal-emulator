"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Button, type ButtonVariant } from "@/components/ui/button";
import { IconClock, IconRefresh } from "@/components/layout/header/icons";
import { IconX } from "@/components/ui/icons";
import { reloadSamples, syncAll, syncDataType } from "@/app/actions/sync";
import { useOutsideClick } from "@/lib/use-outside-click";
import { fmtRelativeTime } from "@/lib/format";
import type { SyncStatus } from "@/lib/sync-status";
import type { SyncDataType } from "@/lib/sync-store";

// ─── Helpers ─────────────────────────────────────────────────────────────────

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

export function SyncIndicator({
  initialStatus,
}: {
  /**
   * Server-read sync status (app/dashboard/layout.tsx). Seeding from it is
   * what removes the mount fetch: the chip's label and colour are right in
   * the first paint rather than one round-trip later (#94).
   */
  initialStatus: SyncStatus;
}) {
  const [status, setStatus] = useState<SyncStatus>(initialStatus);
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

  // Refresh on a slow tick only — a sync that happened in ANOTHER tab or from
  // the MCP endpoint would otherwise leave this chip claiming a stale time.
  // No fetch on mount: the server render already carried the current status.
  useEffect(() => {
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

  // ── What the full-sync action actually is ──────────────────────────────────

  // Offline = the data on screen is the local sample set, not real synced data.
  // It gets its own distinct (non-green) treatment so it's never mistaken for
  // a fresh sync of real data.
  const offline = status.mode === "offline";
  // A stored sandbox profile is what makes "Sync real data" possible now:
  // there is no env credential pair to fall back on.
  const hasProfiles = status.hasProfiles;

  // ONE condition decides both the label and the click. It used to be two:
  // the button read "Reload samples" whenever no profile was stored, while
  // the click always called syncAll() — which reseeds only when
  // STUDIO_OFFLINE pins offline, and otherwise refuses with "no sandbox
  // credentials". So the state the wizard's own "Start offline instead"
  // produces (a data source on record, zero profiles, no pin) answered a
  // button promising to reload the samples with a red banner asking for
  // credentials, and reseeded nothing. Splitting the promise from the action
  // is what made that possible, so they are derived together here.
  const reloadingSamples = offline && !hasProfiles;

  // ── Sync handlers ──────────────────────────────────────────────────────────

  async function handleSyncAll() {
    setSyncing("all");
    setError(null);
    const result = reloadingSamples ? await reloadSamples() : await syncAll();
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

  const globalStatus = status.globalStatus;

  // Sync freshness IS the chip's colour, so the state picks the variant:
  // violet for "these are samples, not real data", then red / amber / green
  // for never / stale / recent (#98).
  const chipVariant: Record<string, ButtonVariant> = {
    mock: "info",
    never: "danger",
    stale: "warn",
    recent: "ok",
  };

  const chipState = offline ? "mock" : globalStatus;

  // Find the most recent sync timestamp across all types for the chip label
  const mostRecent =
    status.meta
      .filter((m) => m.lastSynced !== null)
      .sort(
        (a, b) =>
          new Date(b.lastSynced!).getTime() - new Date(a.lastSynced!).getTime(),
      )[0]?.lastSynced ?? null;

  // The same flag the click reads, so the promise and the action cannot drift.
  const offlineActionLabel = reloadingSamples
    ? "Reload samples"
    : "Sync real data";

  const chipLabel =
    syncing === "all"
      ? "Syncing…"
      : offline
        ? "Sample data"
        : globalStatus === "never"
          ? "Sync"
          : fmtRelativeTime(mostRecent);

  // ── Dot colours for per-type rows ──────────────────────────────────────────
  const dotColor: Record<string, string> = {
    never: "bg-red-500",
    stale: "bg-amber-500",
    recent: "bg-green-500",
  };

  return (
    <div className="relative" ref={panelRef}>
      {/* ── Chip ─────────────────────────────────────────────────────────── */}
      <Button
        ref={triggerRef}
        variant={chipVariant[chipState]}
        pill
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
        className="font-medium disabled:opacity-70"
      >
        <IconRefresh
          className={syncing === "all" ? "animate-spin" : undefined}
        />
        {chipLabel}
      </Button>

      {/* ── Dropdown panel ───────────────────────────────────────────────── */}
      {open && (
        <div className="absolute right-0 top-full z-50 mt-2 w-[340px] rounded-lg border border-zinc-700 bg-zinc-900 shadow-2xl">
          {/* Header */}
          <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
            <p className="text-xs font-semibold text-zinc-200">PayPal Sync</p>
            <Button
              variant="ghost"
              size="none"
              onClick={() => setOpen(false)}
              aria-label="Close sync details"
            >
              <IconX size={11} />
            </Button>
          </div>

          {/* Sync all row */}
          <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
            <div>
              <p className="text-xs text-zinc-400">
                {offline ? "Data source" : "Last full sync"}
              </p>
              <p className="mt-0.5 text-sm font-medium text-zinc-200">
                {offline ? "Sample data" : fmtRelativeTime(mostRecent)}
              </p>
            </div>
            <Button
              variant={offline && !reloadingSamples ? "ok" : "primary"}
              onClick={handleSyncAll}
              disabled={!!syncing}
              title={
                reloadingSamples
                  ? "Reload the offline sample dataset"
                  : offline
                    ? "Pull your real PayPal data and leave offline mode"
                    : "Sync all data from PayPal"
              }
              className="font-medium"
            >
              <IconRefresh
                className={syncing === "all" ? "animate-spin" : undefined}
              />
              {syncing === "all"
                ? "Syncing…"
                : offline
                  ? offlineActionLabel
                  : "Sync all"}
            </Button>
          </div>

          {/* Per-type rows */}
          <div className="divide-y divide-zinc-800/60">
            {status.meta.map((m) => {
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
                        {offline
                          ? "Sample data"
                          : fmtRelativeTime(m.lastSynced)}
                      </p>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    onClick={() => void handleSyncType(m.dataType)}
                    disabled={!!syncing || offline}
                    title={
                      offline
                        ? "Per-type sync is disabled in offline mode"
                        : TYPE_SUB[m.dataType]
                    }
                    className="ml-3 flex-shrink-0 font-medium disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {isSyncingThis ? "…" : "Sync"}
                  </Button>
                </div>
              );
            })}
          </div>

          {/* Footer */}
          <div className="flex items-center justify-between border-t border-zinc-800 px-4 py-2.5">
            <div className="flex items-center gap-1 text-[10px] text-zinc-400">
              <IconClock />
              Window: last {status.syncDays} days
            </div>
            {/* The tab the sync window is actually on. This link sits
                beside "Window: last N days", and the bare url lands on the
                Sandbox tab, which does not carry that control — so the one
                thing a developer opened this popover to change would have
                been on another tab. */}
            <Link
              href="/dashboard/settings?tab=webhooks"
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
              <Button
                variant="link"
                size="none"
                onClick={() => setError(null)}
                className="mt-1.5 text-xs text-red-500 hover:text-red-400"
              >
                Dismiss
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
