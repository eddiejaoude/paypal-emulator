/**
 * The relay control's face. While nothing is running it is a split control:
 * the main button starts the tunnel, the chevron opens the mode menu. Once
 * something is running, recovering or failed it is one chip whose colour IS
 * the relay's state (#98) — red for failed, amber for degraded or
 * reconnecting, green for up. All of it presentation: the toggle beside this
 * module owns every value read here.
 */

import type { RefObject } from "react";
import { Button } from "@/components/ui/button";
import type { TunnelState } from "@/types";
import type { PollerState } from "@/lib/poller";
import { useHeaderStatusAttention } from "@/components/layout/header/status-group";

/**
 * Which phase of a start/stop the chip is narrating. Owned here because the
 * label is the only thing that reads it.
 */
export type SyncPhase = "idle" | "connecting" | "syncing" | "stopping";

// ─── Icons ───────────────────────────────────────────────────────────────────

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

export function RelayChip({
  tunnel,
  polling,
  isPending,
  syncPhase,
  syncError,
  pollingFailed,
  idle,
  showMenu,
  showDetails,
  menuTriggerRef,
  chipRef,
  onStart,
  onToggleMenu,
  onToggleDetails,
}: {
  tunnel: TunnelState;
  polling: PollerState;
  /** A start/stop THIS user asked for is in flight. */
  isPending: boolean;
  syncPhase: SyncPhase;
  syncError: string | null;
  /** Poll mode failed to START (offline / no credentials) — a red chip. */
  pollingFailed: boolean;
  /** Nothing running, recovering, or failed: show the split mode picker. */
  idle: boolean;
  showMenu: boolean;
  /**
   * The details popover behind the chip is open. Read as aria-expanded, which
   * is also how the Status panel knows its first Escape is this popover's.
   */
  showDetails: boolean;
  /** Escape hands focus back to whichever control opened a popover. */
  menuTriggerRef: RefObject<HTMLButtonElement | null>;
  chipRef: RefObject<HTMLButtonElement | null>;
  onStart: () => void;
  onToggleMenu: () => void;
  onToggleDetails: () => void;
}) {
  const { active, webhookError, error, reconnecting } = tunnel;
  // "Tunnel error" and "Polling error", the two red faces below, so the
  // collapsed Status button counts them while the chip is behind it (#1206).
  useHeaderStatusAttention(
    "relay",
    !idle && !isPending && (Boolean(error) || pollingFailed),
  );

  return idle ? (
    /* Split control: main button starts the tunnel (the default relay);
           the chevron opens the mode menu where poll mode lives. */
    <div className="flex items-stretch">
      <Button
        variant="ghost"
        size="none"
        onClick={onStart}
        className="toolbar-chip gap-2 rounded-l-full border border-zinc-700 bg-zinc-900 py-1.5 pl-3 pr-2 text-xs font-medium hover:border-zinc-600"
      >
        <span className="text-zinc-500">
          <IconTunnel />
        </span>
        Enable tunnel
      </Button>
      <Button
        ref={menuTriggerRef}
        variant="ghost"
        size="none"
        onClick={onToggleMenu}
        aria-label="Choose webhook relay mode"
        aria-haspopup="menu"
        aria-expanded={showMenu}
        className="toolbar-chip rounded-r-full border border-l-0 border-zinc-700 bg-zinc-900 px-1.5"
      >
        <svg width="10" height="10" viewBox="0 0 16 16" fill="none" aria-hidden>
          <path
            d="M4 6l4 4 4-4"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </Button>
    </div>
  ) : (
    <Button
      ref={chipRef}
      // The chip's colour IS the relay's state (#98): red for failed,
      // amber for degraded or reconnecting, green for up, violet-free
      // zinc for idle. Poll mode's orange folded into the amber "not
      // fully healthy" hue — it was the only orange in PayPal Emulator.
      variant={
        error || pollingFailed
          ? "danger"
          : reconnecting ||
              polling.active ||
              (active && (webhookError || syncError))
            ? "warn"
            : active
              ? "ok"
              : isPending && syncPhase === "syncing"
                ? "primary"
                : "default"
      }
      pill
      onClick={onToggleDetails}
      aria-expanded={showDetails}
      disabled={isPending}
      className="toolbar-chip toolbar-enter gap-2 font-medium"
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
            ? `Polling: retrying in ${Math.round(polling.backoffMs / 1000)}s`
            : polling.lastError
              ? "Polling: retrying"
              : syncError
                ? "Polling: sync failed"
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
          Tunnel up: webhook failed
        </>
      ) : active && syncError ? (
        // Same trap for the auto-sync: relay is up but the data pull was
        // refused/failed, so the dashboard is NOT showing fresh data.
        <>
          <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
          Tunnel up: sync failed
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
    </Button>
  );
}
