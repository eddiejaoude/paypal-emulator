"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useCallback,
  useTransition,
} from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import type { SearchItem } from "@/app/api/studio/search/route";
import type { ForwardTargetHealth } from "@/lib/forward-target";
import type { SyncStatus } from "@/lib/sync-status";
import { SyncIndicator } from "@/components/layout/sync-indicator";
import { McpToggle } from "@/components/layout/mcp-toggle";
import { NavDrawerTrigger } from "@/components/layout/nav-drawer";
import { useOutsideClick } from "@/lib/use-outside-click";
import type { TunnelState } from "@/types";
import { getTunnelStatus, startTunnel, stopTunnel } from "@/app/actions/tunnel";
import {
  getPollingStatus,
  startPollingAction,
  stopPollingAction,
} from "@/app/actions/poller";
import type { PollerState } from "@/lib/poller";
import { syncAll } from "@/app/actions/sync";
import { IconX } from "@/components/ui/icons";

// ─── Icons ───────────────────────────────────────────────────────────────────

function IconSearch() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle
        cx="6.5"
        cy="6.5"
        r="4.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M10 10l3.5 3.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconTunnel() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M2 4h12M2 8h12M2 12h12"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M8 2v12"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeDasharray="2 2"
      />
    </svg>
  );
}

function IconArrow() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M3 8h10M9 4l4 4-4 4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// ─── Search overlay ───────────────────────────────────────────────────────────

const TYPE_LABELS: Record<string, string> = {
  order: "Order",
  transaction: "Transaction",
  event: "Webhook Event",
  subscriber: "Subscriber",
};

/** Ids wiring the input's combobox semantics to the result list. */
const LISTBOX_ID = "search-results";
const optionId = (i: number) => `search-result-${i}`;

function SearchOverlay({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  // null while loading — the index is fetched fresh on every open so results
  // always match the data on screen (synced real data, or samples offline).
  const [index, setIndex] = useState<SearchItem[] | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/studio/search")
      .then((res) => res.json() as Promise<SearchItem[]>)
      .then((items) => {
        if (!cancelled) setIndex(items);
      })
      .catch(() => {
        if (!cancelled) setIndex([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const go = useCallback(
    (href: string) => {
      onClose();
      router.push(href);
    },
    [onClose, router],
  );

  const results = useMemo(
    () =>
      query.trim().length > 0 && index
        ? index
            .filter(
              (r) =>
                r.id.toLowerCase().includes(query.toLowerCase()) ||
                r.label.toLowerCase().includes(query.toLowerCase()) ||
                r.sub.toLowerCase().includes(query.toLowerCase()),
            )
            .slice(0, 8)
        : [],
    [query, index],
  );

  // Reset the highlighted result whenever the query changes. Adjusting state
  // during render (instead of in an effect) avoids an extra render pass.
  const [prevQuery, setPrevQuery] = useState(query);
  if (query !== prevQuery) {
    setPrevQuery(query);
    setActive(0);
  }

  const panelRef = useRef<HTMLDivElement>(null);

  // Focus the input on open; restore focus to the trigger on close.
  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    return () => previouslyFocused?.focus();
  }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      // Keep Tab inside the dialog — without this it escapes into the page
      // behind the backdrop.
      if (e.key === "Tab" && panelRef.current) {
        const focusables = panelRef.current.querySelectorAll<HTMLElement>(
          'button, input, [tabindex]:not([tabindex="-1"])',
        );
        if (focusables.length > 0) {
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActive((a) => Math.min(a + 1, results.length - 1));
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActive((a) => Math.max(a - 1, 0));
      }
      if (e.key === "Enter" && results[active]) {
        e.preventDefault();
        go(results[active].href);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [results, active, onClose, go]);

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh]">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
        onClick={onClose}
      />

      {/* Panel */}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Search payments, events, and subscribers"
        className="relative z-10 w-full max-w-xl overflow-hidden rounded-xl border border-zinc-700 bg-zinc-900 shadow-2xl"
      >
        {/* Input */}
        <div className="flex items-center gap-3 border-b border-zinc-800 px-4 py-3">
          <span className="text-zinc-500">
            <IconSearch />
          </span>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search payments, events, subscribers..."
            // Arrow keys move a highlight the input never leaves, so the
            // relationship has to be spelled out: combobox + listbox +
            // aria-activedescendant is what tells a screen reader which
            // result Enter would open.
            role="combobox"
            aria-label="Search payments, events, and subscribers"
            aria-autocomplete="list"
            aria-expanded={results.length > 0}
            aria-controls={results.length > 0 ? LISTBOX_ID : undefined}
            aria-activedescendant={
              results.length > 0 ? optionId(active) : undefined
            }
            className="flex-1 bg-transparent font-mono text-sm text-zinc-200 placeholder:text-zinc-400 focus:outline-none"
          />
          <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 font-mono text-xs text-zinc-400">
            esc
          </kbd>
        </div>

        {/* The list changing length is the only answer a query gets; sighted
            users read it, so announce it too. */}
        <p aria-live="polite" className="sr-only">
          {query.trim().length === 0
            ? ""
            : index === null
              ? "Loading results"
              : `${results.length} result${results.length === 1 ? "" : "s"}`}
        </p>

        {/* Results */}
        {results.length > 0 ? (
          <ul
            id={LISTBOX_ID}
            role="listbox"
            aria-label="Search results"
            className="max-h-80 overflow-y-auto py-2"
          >
            {results.map((r, i) => (
              <li
                key={r.id}
                id={optionId(i)}
                role="option"
                aria-selected={i === active}
                onClick={() => go(r.href)}
                onMouseEnter={() => setActive(i)}
                className={`flex w-full cursor-pointer items-center justify-between px-4 py-2.5 text-left transition-colors ${
                  i === active ? "bg-zinc-800" : "hover:bg-zinc-800/50"
                }`}
              >
                <div>
                  <span className="mr-2 rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                    {TYPE_LABELS[r.type]}
                  </span>
                  <span className="font-mono text-sm text-zinc-200">
                    {r.label}
                  </span>
                  <p className="mt-0.5 text-xs text-zinc-400">{r.sub}</p>
                </div>
                {i === active && (
                  <span className="text-zinc-500">
                    <IconArrow />
                  </span>
                )}
              </li>
            ))}
          </ul>
        ) : query.trim().length > 0 ? (
          <div className="px-4 py-8 text-center text-sm text-zinc-400">
            {index === null ? (
              "Loading your data…"
            ) : (
              <>
                No results for{" "}
                <span className="font-mono text-zinc-400">
                  &quot;{query}&quot;
                </span>
              </>
            )}
          </div>
        ) : (
          <div className="px-4 py-6">
            <p className="mb-2 text-xs font-medium uppercase tracking-widest text-zinc-400">
              Quick jump
            </p>
            <div className="grid grid-cols-2 gap-1">
              {[
                {
                  label: "Payments",
                  sub: "Orders & transactions",
                  href: "/dashboard/payments",
                },
                {
                  label: "Webhooks",
                  sub: "Event feed",
                  href: "/dashboard/webhooks",
                },
                {
                  label: "Subscriptions",
                  sub: "Plans & subscribers",
                  href: "/dashboard/subscriptions",
                },
                {
                  label: "Sync History",
                  sub: "Sync run history",
                  href: "/dashboard/logs",
                },
              ].map((item) => (
                <button
                  key={item.href}
                  type="button"
                  onClick={() => go(item.href)}
                  className="rounded-lg px-3 py-2 text-left transition-colors hover:bg-zinc-800"
                >
                  <p className="text-sm text-zinc-300">{item.label}</p>
                  <p className="text-xs text-zinc-400">{item.sub}</p>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="flex items-center gap-4 border-t border-zinc-800 px-4 py-2">
          <span className="flex items-center gap-1 text-xs text-zinc-400">
            <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1 font-mono text-[10px]">
              ↑
            </kbd>
            <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1 font-mono text-[10px]">
              ↓
            </kbd>
            navigate
          </span>
          <span className="flex items-center gap-1 text-xs text-zinc-400">
            <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1.5 font-mono text-[10px]">
              ↵
            </kbd>
            open
          </span>
        </div>
      </div>
    </div>
  );
}

// ─── Tunnel toggle ────────────────────────────────────────────────────────────

const WEBHOOK_PATH = "/api/webhooks/paypal";

/**
 * Spawns a Cloudflare Quick Tunnel via the `startTunnel` server action, which:
 *   1. Runs `cloudflared tunnel --url http://127.0.0.1:2999`
 *   2. Parses stdout/stderr for the trycloudflare.com URL
 *   3. Registers the URL as a PayPal webhook (if credentials are set)
 *   4. Stores the webhook ID for cleanup on stop
 *
 * The cloudflared binary is an opt-in download (`npm run tunnel:install`).
 *
 * If the tunnel process dies mid-session, the server respawns it with
 * backoff and re-registers the webhook (lib/tunnel.ts) — the chip polls
 * status while the tunnel is up or recovering so that whole recovery is
 * visible here without any user interaction.
 *
 * Both states arrive from the server render (app/dashboard/layout.tsx), so
 * `isPending` now means one thing only: a start/stop THIS user asked for is
 * in flight. It used to also cover the mount-time restore, which ran in the
 * same transition — so every navigation painted the amber "Connecting…" chip
 * for one round-trip while no relay was starting at all (#94).
 */
function TunnelToggle({
  initialTunnel,
  initialPolling,
}: {
  initialTunnel: TunnelState;
  initialPolling: PollerState;
}) {
  const [tunnel, setTunnel] = useState<TunnelState>(initialTunnel);
  const [polling, setPolling] = useState<PollerState>(initialPolling);
  const [isPending, startTransition] = useTransition();
  const [showDetails, setShowDetails] = useState(false);
  const [showMenu, setShowMenu] = useState(false);
  const detailsRef = useRef<HTMLDivElement>(null);
  /** The chevron that opens the mode menu, and the chip that opens the
      details popover — Escape hands focus back to whichever one is open. */
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const chipRef = useRef<HTMLButtonElement>(null);
  // Tracks the active phase so the button label stays meaningful throughout the full flow
  const [syncPhase, setSyncPhase] = useState<
    "idle" | "connecting" | "syncing" | "stopping"
  >("idle");
  // The relay can start fine while the follow-up auto-sync fails (e.g. the
  // live-escalation refusal, expired credentials). Surface that instead of
  // silently showing sample data as freshly synced.
  const [syncError, setSyncError] = useState<string | null>(null);

  // Poll while the tunnel is up or recovering: auto-recovery (respawn +
  // webhook re-registration after an unexpected process death) happens
  // entirely server-side, and without polling the chip would keep showing a
  // green "active" for a tunnel that is actually down or mid-recovery.
  useEffect(() => {
    if (!tunnel.active && !tunnel.reconnecting && !polling.active) return;
    const id = setInterval(async () => {
      try {
        const [tunnelState, pollerState] = await Promise.all([
          getTunnelStatus(),
          getPollingStatus(),
        ]);
        setTunnel(tunnelState);
        setPolling(pollerState);
      } catch {
        // keep previous state on transient network error
      }
    }, 3_000);
    return () => clearInterval(id);
  }, [tunnel.active, tunnel.reconnecting, polling.active]);

  function handleStart() {
    setShowMenu(false);
    setSyncPhase("connecting");
    startTransition(async () => {
      const state = await startTunnel();
      setTunnel(state);
      // Starting the tunnel stops poll mode (mutual exclusion) — reflect it
      setPolling(await getPollingStatus());
      // Auto-sync all data once the tunnel is live so the dashboard shows fresh data
      if (state.active) {
        setSyncPhase("syncing");
        const sync = await syncAll();
        setSyncError(sync.success ? null : (sync.error ?? "Sync failed"));
        if (sync.success) window.dispatchEvent(new Event("paypal:synced"));
      }
      setSyncPhase("idle");
    });
  }

  function handleStop() {
    setShowDetails(false);
    setSyncError(null);
    setSyncPhase("stopping");
    startTransition(async () => {
      const state = await stopTunnel();
      setTunnel(state);
      setSyncPhase("idle");
    });
  }

  function handleStartPolling() {
    setShowMenu(false);
    setSyncPhase("connecting");
    startTransition(async () => {
      const state = await startPollingAction();
      setPolling(state);
      // Starting poll mode stops the tunnel (mutual exclusion) — reflect it
      setTunnel(await getTunnelStatus());
      if (state.active) {
        setSyncPhase("syncing");
        const sync = await syncAll();
        setSyncError(sync.success ? null : (sync.error ?? "Sync failed"));
        if (sync.success) window.dispatchEvent(new Event("paypal:synced"));
      }
      setSyncPhase("idle");
    });
  }

  function handleStopPolling() {
    setShowDetails(false);
    setSyncError(null);
    setSyncPhase("stopping");
    startTransition(async () => {
      setPolling(await stopPollingAction());
      setSyncPhase("idle");
    });
  }

  function dismissError() {
    setTunnel((s) => ({ ...s, error: null }));
    setShowDetails(false);
  }

  /** A failed poll START (offline / no credentials) — reset clears it. */
  function dismissPollingError() {
    setShowDetails(false);
    startTransition(async () => {
      setPolling(await stopPollingAction());
    });
  }

  // Close popover on outside click
  useOutsideClick(detailsRef, () => {
    setShowDetails(false);
    setShowMenu(false);
  });

  // Escape closes whichever of the two popovers is open and returns focus to
  // the control that opened it — the payload drawer's contract, which the
  // header's own popovers never kept.
  useEffect(() => {
    if (!showMenu && !showDetails) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (showMenu) {
        setShowMenu(false);
        menuTriggerRef.current?.focus();
      } else {
        setShowDetails(false);
        chipRef.current?.focus();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showMenu, showDetails]);

  const { active, url, webhookId, error, webhookError, reconnecting } = tunnel;
  /** Poll mode failed to START (offline / no credentials) — a red chip. */
  const pollingFailed = !polling.active && polling.lastError !== null;
  /** Nothing running, recovering, or failed: show the split mode picker. */
  const idle =
    !isPending &&
    !active &&
    !reconnecting &&
    !error &&
    !polling.active &&
    !pollingFailed;

  return (
    <div className="relative" ref={detailsRef}>
      {idle ? (
        /* Split control: main button starts the tunnel (the default relay);
           the chevron opens the mode menu where poll mode lives. */
        <div className="flex items-stretch">
          <button
            type="button"
            onClick={handleStart}
            className="flex items-center gap-2 rounded-l-full border border-zinc-700 bg-zinc-900 py-1.5 pl-3 pr-2 text-xs font-medium text-zinc-400 transition-all hover:border-zinc-600 hover:text-zinc-200"
          >
            <span className="text-zinc-500">
              <IconTunnel />
            </span>
            Enable tunnel
          </button>
          <button
            ref={menuTriggerRef}
            type="button"
            onClick={() => setShowMenu((s) => !s)}
            aria-label="Choose webhook relay mode"
            aria-haspopup="menu"
            aria-expanded={showMenu}
            className="flex items-center rounded-r-full border border-l-0 border-zinc-700 bg-zinc-900 px-1.5 text-zinc-500 transition-all hover:text-zinc-200"
          >
            <svg
              width="10"
              height="10"
              viewBox="0 0 16 16"
              fill="none"
              aria-hidden
            >
              <path
                d="M4 6l4 4 4-4"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
      ) : (
        <button
          ref={chipRef}
          type="button"
          onClick={() => setShowDetails((s) => !s)}
          disabled={isPending}
          className={`flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-all ${
            error
              ? "border-red-800 bg-red-950/30 text-red-400 hover:bg-red-950/50"
              : pollingFailed
                ? "border-red-800 bg-red-950/30 text-red-400 hover:bg-red-950/50"
                : reconnecting
                  ? "border-amber-800 bg-amber-950/40 text-amber-400 hover:bg-amber-950/60"
                  : polling.active
                    ? "border-orange-800 bg-orange-950/40 text-orange-400 hover:bg-orange-950/60"
                    : active && (webhookError || syncError)
                      ? "border-amber-800 bg-amber-950/40 text-amber-400 hover:bg-amber-950/60"
                      : active
                        ? "border-green-800 bg-green-950 text-green-400 hover:bg-green-900"
                        : isPending
                          ? syncPhase === "syncing"
                            ? "cursor-wait border-blue-900/50 bg-blue-950/20 text-blue-400"
                            : "cursor-wait border-zinc-700 bg-zinc-800 text-zinc-500"
                          : "border-zinc-700 bg-zinc-900 text-zinc-400 hover:border-zinc-600 hover:text-zinc-200"
          }`}
        >
          {isPending ? (
            <>
              <span
                className={`h-1.5 w-1.5 animate-pulse rounded-full ${
                  syncPhase === "syncing" ? "bg-blue-400" : "bg-amber-400"
                }`}
              />
              {syncPhase === "syncing"
                ? "Syncing data…"
                : syncPhase === "stopping"
                  ? "Stopping…"
                  : "Connecting…"}
            </>
          ) : error ? (
            <>
              <span className="h-1.5 w-1.5 rounded-full bg-red-400" />
              Tunnel error
            </>
          ) : pollingFailed ? (
            <>
              <span className="h-1.5 w-1.5 rounded-full bg-red-400" />
              Polling error
            </>
          ) : polling.active ? (
            <>
              <span className="relative flex h-1.5 w-1.5">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-orange-400 opacity-75" />
                <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-orange-400" />
              </span>
              {polling.backoffMs > 0
                ? `Polling — retrying in ${Math.round(polling.backoffMs / 1000)}s`
                : polling.lastError
                  ? "Polling — retrying"
                  : syncError
                    ? "Polling — sync failed"
                    : "Polling PayPal"}
            </>
          ) : reconnecting ? (
            <>
              <span className="relative flex h-1.5 w-1.5">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-75" />
                <span className="relative inline-flex h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" />
              </span>
              Tunnel reconnecting…
            </>
          ) : active && webhookError ? (
            // The tunnel is up but PayPal registration failed — events will
            // never arrive. A green chip here reads as "all good" and sends the
            // developer waiting for webhooks that can't come.
            <>
              <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
              Tunnel up — webhook failed
            </>
          ) : active && syncError ? (
            // Same trap for the auto-sync: relay is up but the data pull was
            // refused/failed, so the dashboard is NOT showing fresh data.
            <>
              <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
              Tunnel up — sync failed
            </>
          ) : active ? (
            <>
              <span className="relative flex h-1.5 w-1.5">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-green-400 opacity-75" />
                <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-green-400" />
              </span>
              Tunnel active
            </>
          ) : (
            <>
              <span className="text-zinc-500">
                <IconTunnel />
              </span>
              Enable tunnel
            </>
          )}
        </button>
      )}

      {/* Relay mode menu (idle only) */}
      {idle && showMenu && (
        <div
          role="menu"
          aria-label="Webhook relay mode"
          className="absolute right-0 top-full z-50 mt-2 w-80 rounded-lg border border-zinc-700 bg-zinc-900 p-1.5 shadow-xl"
        >
          <button
            type="button"
            role="menuitem"
            onClick={handleStart}
            className="w-full rounded-md px-3 py-2 text-left transition-colors hover:bg-zinc-800"
          >
            <p className="text-xs font-medium text-zinc-200">
              Cloudflare tunnel
            </p>
            <p className="mt-0.5 text-[11px] text-zinc-400">
              Public URL — PayPal pushes deliveries in real time, signatures
              intact. Needs the cloudflared binary.
            </p>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={handleStartPolling}
            className="w-full rounded-md px-3 py-2 text-left transition-colors hover:bg-zinc-800"
          >
            <p className="text-xs font-medium text-zinc-200">
              Poll PayPal <span className="text-zinc-400">(no tunnel)</span>
            </p>
            <p className="mt-0.5 text-[11px] text-zinc-400">
              Studio pulls new events every few seconds — no inbound
              connectivity, works behind firewalls. Forwards are Studio-signed
              and verify through Studio&apos;s API base.
            </p>
          </button>
        </div>
      )}

      {/* Polling active popover */}
      {polling.active && showDetails && (
        <div className="absolute right-0 top-full z-50 mt-2 w-80 rounded-lg border border-orange-800/50 bg-zinc-900 p-4 shadow-xl">
          <div className="flex items-start justify-between">
            <p className="text-xs font-semibold text-orange-400">
              Polling PayPal for webhooks
            </p>
            <button
              type="button"
              onClick={() => setShowDetails(false)}
              aria-label="Close polling details"
              className="text-zinc-500 hover:text-zinc-400"
            >
              <IconX />
            </button>
          </div>

          <div className="mt-3 space-y-2.5">
            <div>
              <p className="text-xs text-zinc-400">Checks every</p>
              <p className="mt-0.5 font-mono text-xs text-zinc-300">
                {Math.round(polling.intervalMs / 1000)}s
                {polling.lastPollAt
                  ? ` · last poll ${new Date(polling.lastPollAt).toLocaleTimeString()}`
                  : ""}
              </p>
            </div>
            <div>
              <p className="text-xs text-zinc-400">This session</p>
              <p className="mt-0.5 font-mono text-xs text-zinc-300">
                {polling.eventsSeen} new event
                {polling.eventsSeen === 1 ? "" : "s"} ·{" "}
                {polling.eventsForwarded} forwarded
              </p>
            </div>
            {polling.lastError && (
              <p className="text-xs text-amber-400 break-words">
                Last poll failed: {polling.lastError} —{" "}
                {polling.backoffMs > 0
                  ? `backing off after ${polling.consecutiveFailures} consecutive ` +
                    `failure${polling.consecutiveFailures === 1 ? "" : "s"}; ` +
                    `next attempt in ${Math.round(polling.backoffMs / 1000)}s.`
                  : "retrying on the next tick."}
              </p>
            )}
            {syncError && (
              <p className="text-xs text-amber-400 break-words">
                Auto-sync failed: {syncError} — the dashboard may be showing
                stale data. Use the Sync button to retry.
              </p>
            )}
          </div>

          <div className="mt-3 rounded border border-zinc-800 bg-zinc-950 px-3 py-2">
            <p className="text-xs text-zinc-400">
              PayPal never delivered these events, so forwards are{" "}
              <strong className="text-zinc-400">signed by Studio</strong>{" "}
              instead: a handler that verifies through Studio&apos;s API base
              (the <code className="font-mono text-zinc-400">/api/paypal</code>{" "}
              proxy or the emulator) gets SUCCESS — and FAILURE on tampering —
              exactly like a pushed delivery. Verifying against PayPal directly
              can&apos;t pass; forwards carry{" "}
              <code className="font-mono text-zinc-400">
                x-studio-signature-verification: polled
              </code>{" "}
              so your handler can tell.
            </p>
          </div>

          <button
            type="button"
            onClick={handleStopPolling}
            disabled={isPending}
            className="mt-3 w-full rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 transition-colors hover:text-zinc-100 disabled:cursor-wait disabled:opacity-50"
          >
            Stop polling
          </button>
        </div>
      )}

      {/* Polling failed-to-start popover */}
      {pollingFailed && showDetails && (
        <div className="absolute right-0 top-full z-50 mt-2 w-80 rounded-lg border border-red-800/50 bg-zinc-900 p-4 shadow-xl">
          <div className="flex items-start justify-between">
            <p className="text-xs font-semibold text-red-400">
              Poll mode unavailable
            </p>
            <button
              type="button"
              onClick={() => setShowDetails(false)}
              aria-label="Close polling error details"
              className="text-zinc-500 hover:text-zinc-400"
            >
              <IconX />
            </button>
          </div>
          <p className="mt-2 text-xs text-zinc-400 break-words">
            {polling.lastError}
          </p>
          <button
            type="button"
            onClick={dismissPollingError}
            disabled={isPending}
            className="mt-3 w-full rounded border border-zinc-800 px-3 py-1.5 text-xs text-zinc-400 transition-colors hover:text-zinc-300 disabled:cursor-wait"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Active tunnel details popover */}
      {active && showDetails && url && (
        <div className="absolute right-0 top-full z-50 mt-2 w-80 rounded-lg border border-zinc-700 bg-zinc-900 p-4 shadow-xl">
          <div className="flex items-start justify-between">
            <p className="text-xs font-semibold text-zinc-300">
              Cloudflare tunnel active
            </p>
            <button
              type="button"
              onClick={() => setShowDetails(false)}
              aria-label="Close tunnel details"
              className="text-zinc-500 hover:text-zinc-400"
            >
              <IconX />
            </button>
          </div>

          <div className="mt-3 space-y-2.5">
            <div>
              <p className="text-xs text-zinc-400">Public URL</p>
              <p className="mt-0.5 font-mono text-xs text-green-400 break-all">
                {url}
              </p>
            </div>
            <div>
              <p className="text-xs text-zinc-400">Forwarding to</p>
              <p className="mt-0.5 font-mono text-xs text-zinc-300">
                localhost:2999{WEBHOOK_PATH}
              </p>
            </div>
            <div>
              <p className="text-xs text-zinc-400">Registered with PayPal</p>
              {webhookId ? (
                <>
                  <p className="mt-0.5 font-mono text-xs text-zinc-400 break-all">
                    {url}
                    {WEBHOOK_PATH}
                  </p>
                  <p className="mt-0.5 font-mono text-xs text-zinc-400">
                    ID: {webhookId}
                  </p>
                </>
              ) : webhookError ? (
                <p className="mt-0.5 text-xs text-red-400 break-words">
                  {webhookError} — PayPal events will not reach this tunnel
                  until registration succeeds.
                </p>
              ) : (
                <p className="mt-0.5 text-xs text-zinc-400">
                  Not registered — add PayPal credentials to auto-register on
                  start.
                </p>
              )}
            </div>
            {syncError && (
              <p className="text-xs text-amber-400 break-words">
                Auto-sync failed: {syncError} — the dashboard may be showing
                stale data. Use the Sync button to retry.
              </p>
            )}
          </div>

          <div className="mt-3 rounded border border-zinc-800 bg-zinc-950 px-3 py-2">
            <p className="text-xs text-zinc-400">
              Quick Tunnels generate a new URL each session. Studio registers it
              with PayPal on start and removes it on stop.
            </p>
          </div>

          <button
            type="button"
            onClick={handleStop}
            disabled={isPending}
            className="mt-3 w-full rounded border border-red-900/50 bg-red-950/30 px-3 py-1.5 text-xs text-red-400 transition-colors hover:bg-red-950/50 disabled:cursor-wait disabled:opacity-50"
          >
            Stop tunnel + remove webhook
          </button>
        </div>
      )}

      {/* Reconnecting popover — the process died and Studio is respawning it */}
      {reconnecting && showDetails && (
        <div className="absolute right-0 top-full z-50 mt-2 w-80 rounded-lg border border-amber-800/50 bg-zinc-900 p-4 shadow-xl">
          <div className="flex items-start justify-between">
            <p className="text-xs font-semibold text-amber-400">
              Tunnel reconnecting
            </p>
            <button
              type="button"
              onClick={() => setShowDetails(false)}
              aria-label="Close tunnel reconnect details"
              className="text-zinc-500 hover:text-zinc-400"
            >
              <IconX />
            </button>
          </div>
          <p className="mt-2 text-xs text-zinc-400">
            The cloudflared process exited unexpectedly. Studio is respawning it
            (attempt {tunnel.reconnectAttempt} of 8) and will re-register the
            webhook on the new URL automatically. Events PayPal sends while the
            tunnel is down will not reach Studio.
          </p>
          <button
            type="button"
            onClick={handleStop}
            disabled={isPending}
            className="mt-3 w-full rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 transition-colors hover:text-zinc-100 disabled:cursor-wait disabled:opacity-50"
          >
            Stop trying + stop tunnel
          </button>
        </div>
      )}

      {/* Error popover */}
      {error && showDetails && (
        <div className="absolute right-0 top-full z-50 mt-2 w-72 rounded-lg border border-red-800/50 bg-zinc-900 p-4 shadow-xl">
          <div className="flex items-start justify-between">
            <p className="text-xs font-semibold text-red-400">Tunnel error</p>
            <button
              type="button"
              onClick={() => setShowDetails(false)}
              aria-label="Close tunnel error details"
              className="text-zinc-500 hover:text-zinc-400"
            >
              <IconX />
            </button>
          </div>
          <p className="mt-2 font-mono text-xs text-zinc-400 break-words">
            {error}
          </p>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              onClick={() => {
                dismissError();
                handleStart();
              }}
              disabled={isPending}
              className="flex-1 rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 transition-colors hover:text-zinc-100 disabled:cursor-wait"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={dismissError}
              className="flex-1 rounded border border-zinc-800 px-3 py-1.5 text-xs text-zinc-400 transition-colors hover:text-zinc-300"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── App indicator ────────────────────────────────────────────────────────────

/**
 * Shows whether STUDIO_FORWARD_URL is configured and the target dev server is
 * reachable.
 *
 * States:
 *   • not configured → grey chip → links to settings to configure it
 *   • configured, not probed yet → grey chip naming the target
 *   • configured + reachable → green ping + host:port
 *   • configured + unreachable → red dot + host:port + "offline" → links to settings
 *
 * The configuration comes from the server render, so the chip is right in the
 * first paint. `reachable` is the one field a server render can't supply — the
 * probe dials the dev server and waits up to 2s for a dead one, and the
 * dashboard layout renders above the page's Suspense boundary, so probing
 * there would stall every navigation. So it is fetched here, and ONLY when
 * there is something to dial whose verdict this chip would show: with no
 * target configured, or with the bypass warning outranking reachability, the
 * server state is the whole answer and no request is made at all (#94).
 */
function AppIndicator({ initial }: { initial: ForwardTargetHealth }) {
  const [health, setHealth] = useState<ForwardTargetHealth>(initial);
  const needsProbe = initial.configured && !initial.unverifiedBypass;

  const check = useCallback(async () => {
    try {
      const res = await fetch("/api/health/forward-target");
      const data = (await res.json()) as ForwardTargetHealth;
      setHealth(data);
    } catch {
      // keep previous state on transient network error
    }
  }, []);

  useEffect(() => {
    if (!needsProbe) return;
    // `check` only calls setState after an `await`, so there is no synchronous
    // state update / cascading render here — this is a standard poll-on-mount,
    // not the anti-pattern the rule targets.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void check();
    const id = setInterval(() => void check(), 30_000);
    return () => clearInterval(id);
  }, [check, needsProbe]);

  // Forward glyph: an arrow delivering into your app (the vertical bar).
  const glyph = (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden
      className="flex-shrink-0"
    >
      <path
        d="M2 8h7M6 4.5 9.5 8 6 11.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M13 3.5v9"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );

  if (!health.configured) {
    return (
      <Link
        href="/dashboard/settings"
        title="Webhook forwarding is off. Set STUDIO_FORWARD_URL to deliver incoming PayPal webhook events to your app's handler. Click to configure."
        className="flex items-center gap-1.5 rounded-full border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-400 transition-colors hover:border-zinc-700 hover:text-zinc-300"
      >
        {glyph}
        Webhooks: off
      </Link>
    );
  }

  // The fail-closed bypass outranks reachability: while it is on, Studio is
  // relaying deliveries it judged forged, and that must be visible on every
  // page rather than only on the Webhooks one.
  if (health.unverifiedBypass) {
    return (
      <Link
        href="/dashboard/webhooks"
        title={`STUDIO_FORWARD_UNVERIFIED=true — deliveries that FAIL signature verification are being forwarded to ${health.url ?? "your app"}. Development only; unset it to restore the fail-closed default.`}
        className="flex items-center gap-1.5 rounded-full border border-red-800 bg-red-950/40 px-3 py-1.5 text-xs text-red-400 transition-colors hover:bg-red-950/60"
      >
        {glyph}
        Forwarding unverified
      </Link>
    );
  }

  // Configured, nothing has dialled it yet: name the target in neutral zinc
  // rather than guess. Same chip geometry as the two verdicts below, so the
  // probe's answer recolours it without moving the row.
  if (health.reachable === null) {
    return (
      <div
        title={`Forwarding incoming PayPal webhook events to ${health.url} — checking whether your dev server is responding.`}
        className="flex items-center gap-1.5 rounded-full border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-400"
      >
        {glyph}
        <span className="text-zinc-500">Webhooks →</span> {health.host}
      </div>
    );
  }

  if (health.reachable) {
    return (
      <div
        title={`Forwarding incoming PayPal webhook events to ${health.url}. Your dev server is responding. Deliveries that fail signature verification are never forwarded.`}
        className="flex items-center gap-1.5 rounded-full border border-green-800 bg-green-950/40 px-3 py-1.5 text-xs text-green-400"
      >
        {glyph}
        <span className="text-green-500/90">Webhooks →</span> {health.host}
      </div>
    );
  }

  // Configured but not reachable — link to settings so they can check/fix it
  return (
    <Link
      href="/dashboard/settings"
      title={`Studio can't reach ${health.url}, so webhook events can't be delivered. Is your dev server running? Click to review settings.`}
      className="flex items-center gap-1.5 rounded-full border border-red-900/50 bg-red-950/20 px-3 py-1.5 text-xs text-red-400 transition-colors hover:bg-red-950/30"
    >
      {glyph}
      {health.host} · unreachable
    </Link>
  );
}

// ─── Header ───────────────────────────────────────────────────────────────────

export function Header({
  initialMcpEnabled = false,
  initialTunnel,
  initialPolling,
  initialSyncStatus,
  initialForwardTarget,
}: {
  /** Server-read MCP flag — saves the toggle a mount fetch and a pop-in. */
  initialMcpEnabled?: boolean;
  /**
   * The rest of the toolbar's state, read on the server the same way (#94).
   * Every chip here used to fetch its own value on mount — four requests per
   * navigation, and a wrong first paint each time.
   *
   * These seed each chip's state; from there the chips keep exactly the
   * update paths they had, and no new one is added: the relay poll while a
   * tunnel is up or recovering, the sync chip's 60s tick and `paypal:synced`
   * listener, the reachability probe, and whatever a start/stop returns. The
   * SSE stream below stays the server-push channel for the dashboard's own
   * server components.
   */
  initialTunnel: TunnelState;
  initialPolling: PollerState;
  initialSyncStatus: SyncStatus;
  initialForwardTarget: ForwardTargetHealth;
}) {
  const router = useRouter();
  const [searchOpen, setSearchOpen] = useState(false);

  const openSearch = useCallback(() => setSearchOpen(true), []);
  const closeSearch = useCallback(() => setSearchOpen(false), []);

  // SSE — re-render server components whenever a webhook or UI refresh signal
  // arrives. Debounced: one PayPal action often delivers several events in a
  // burst (ORDER.APPROVED + CAPTURE.COMPLETED + SALE.COMPLETED), and each
  // refresh re-renders the whole layout + page — collapse a burst into one.
  useEffect(() => {
    const es = new EventSource("/api/studio/stream");
    let timer: ReturnType<typeof setTimeout> | null = null;
    es.onmessage = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        router.refresh();
        // Let SyncIndicator know to re-fetch its status (covers loadMockData + all sync ops)
        window.dispatchEvent(new Event("paypal:synced"));
      }, 300);
    };
    es.onerror = () => {}; // browser reconnects automatically after ~3 s
    return () => {
      if (timer) clearTimeout(timer);
      es.close();
    };
  }, [router]);

  // Cmd+K / Ctrl+K
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setSearchOpen((o) => !o);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <>
      {/* The status chips can't fit beside the drawer trigger below md, so the
          bar wraps them onto their own line(s). Deliberately NOT a horizontal
          scroller: every chip here opens an absolutely positioned popover,
          which an overflow container would clip. Wrapping stays enabled at
          every width — before this, a 768px window pushed the MCP toggle 12px
          past the viewport and the shell's overflow-hidden cut it off. Above
          ~1000px everything fits on one line and min-h-14 keeps the bar the
          same 56px row it always was.

          No page title in here: every dashboard page renders its own <h1>
          60px below, so the header's copy of it was a second <h1> per page —
          and, on the four routes its map never listed, a wrong one reading
          "Dashboard" (#94). The document title is set per route by `metadata`
          instead (#7). */}
      <header className="flex min-h-14 flex-shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-zinc-800 bg-zinc-950 px-3 py-2 sm:px-4 md:px-6">
        {/* Left: drawer trigger (below md) */}
        <div className="flex min-w-0 items-center gap-1">
          <NavDrawerTrigger />
        </div>

        {/* Right: search + tunnel */}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {/* Search trigger */}
          <button
            type="button"
            onClick={openSearch}
            className="flex h-11 items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900 px-3 text-xs text-zinc-400 transition-colors hover:border-zinc-700 hover:text-zinc-300 md:h-auto md:py-1.5"
          >
            <IconSearch />
            <span>Search…</span>
            {/* A phone has no ⌘K to press. */}
            <span className="hidden items-center gap-0.5 sm:flex">
              <kbd className="rounded bg-zinc-800 px-1 font-mono text-[10px]">
                ⌘
              </kbd>
              <kbd className="rounded bg-zinc-800 px-1 font-mono text-[10px]">
                K
              </kbd>
            </span>
          </button>

          {/* Sync status indicator */}
          <SyncIndicator initialStatus={initialSyncStatus} />

          {/* App reachability indicator */}
          <AppIndicator initial={initialForwardTarget} />

          {/* Tunnel toggle */}
          <TunnelToggle
            initialTunnel={initialTunnel}
            initialPolling={initialPolling}
          />

          {/* MCP endpoint toggle */}
          <McpToggle initialEnabled={initialMcpEnabled} />
        </div>
      </header>

      {/* Search overlay */}
      {searchOpen && <SearchOverlay onClose={closeSearch} />}
    </>
  );
}
