"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { getTunnelStatus, startTunnel, stopTunnel } from "@/app/actions/tunnel";
import {
  getPollingStatus,
  startPollingAction,
  stopPollingAction,
} from "@/app/actions/poller";
import { syncAll, type SyncResult } from "@/app/actions/sync";
import { syncFailureNotice } from "@/lib/mode-copy";
import { useOutsideClick } from "@/lib/use-outside-click";
import type { TunnelState } from "@/types";
import type { PollerState } from "@/lib/poller";
import { RelayChip } from "@/components/layout/header/relay-chip";
import { RelayModeMenu } from "@/components/layout/header/relay-mode-menu";
import {
  PollingDetails,
  PollingUnavailable,
} from "@/components/layout/header/poll-popovers";
import {
  TunnelDetails,
  TunnelError,
  TunnelReconnecting,
} from "@/components/layout/header/tunnel-popovers";

// ─── Tunnel toggle ────────────────────────────────────────────────────────────

/**
 * Spawns a Cloudflare Quick Tunnel via the `startTunnel` server action, which:
 *   1. Runs `cloudflared tunnel --url http://127.0.0.1:<port>`, on the port
 *      PayPal Emulator is bound to (lib/tunnel.ts `getTunnelTarget`; 2999 in dev)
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
export function TunnelToggle({
  initialTunnel,
  initialPolling,
  tunnelTarget,
}: {
  initialTunnel: TunnelState;
  initialPolling: PollerState;
  /** What the tunnel forwards to, read on the server (lib/tunnel.ts). */
  tunnelTarget: string;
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
  // The relay can start fine while the follow-up auto-sync fails (expired
  // credentials, a PayPal outage). Surface that instead of
  // silently showing sample data as freshly synced. `paypalSide` is the
  // result's flag that PayPal did not answer or answered 5xx, which links
  // PayPal's sandbox status page beside the sentence (#1033). One state, so
  // the link can never outlive the failure it belongs to.
  const [syncFailure, setSyncFailure] = useState<{
    message: string;
    paypalSide: boolean;
  } | null>(null);

  /** The auto-sync's verdict as `syncFailure` holds it. */
  function noteAutoSync(sync: SyncResult) {
    // `syncFailureNotice` gives the failure and the partial one sentence,
    // and null when everything landed.
    const message = syncFailureNotice(sync);
    setSyncFailure(
      message === null
        ? null
        : { message, paypalSide: sync.paypalSideFailure === true },
    );
  }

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
        const sync = await syncAll("auto");
        // The auto-sync attempts every data type independently, so it can
        // land rows AND lose a type.
        noteAutoSync(sync);
        if (sync.success) window.dispatchEvent(new Event("paypal:synced"));
      }
      setSyncPhase("idle");
    });
  }

  function handleStop() {
    setShowDetails(false);
    setSyncFailure(null);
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
        const sync = await syncAll("auto");
        noteAutoSync(sync);
        if (sync.success) window.dispatchEvent(new Event("paypal:synced"));
      }
      setSyncPhase("idle");
    });
  }

  function handleStopPolling() {
    setShowDetails(false);
    setSyncFailure(null);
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
      <RelayChip
        tunnel={tunnel}
        polling={polling}
        isPending={isPending}
        syncPhase={syncPhase}
        syncError={syncFailure?.message ?? null}
        pollingFailed={pollingFailed}
        idle={idle}
        showMenu={showMenu}
        showDetails={showDetails}
        menuTriggerRef={menuTriggerRef}
        chipRef={chipRef}
        onStart={handleStart}
        onToggleMenu={() => setShowMenu((s) => !s)}
        onToggleDetails={() => setShowDetails((s) => !s)}
      />

      {/* Relay mode menu (idle only) */}
      {idle && showMenu && (
        <RelayModeMenu
          onStartTunnel={handleStart}
          onStartPolling={handleStartPolling}
        />
      )}

      {/* Polling active popover */}
      {polling.active && showDetails && (
        <PollingDetails
          polling={polling}
          syncError={syncFailure?.message ?? null}
          syncStatusLink={syncFailure?.paypalSide === true}
          isPending={isPending}
          onClose={() => setShowDetails(false)}
          onStop={handleStopPolling}
        />
      )}

      {/* Polling failed-to-start popover */}
      {pollingFailed && showDetails && (
        <PollingUnavailable
          polling={polling}
          isPending={isPending}
          onClose={() => setShowDetails(false)}
          onDismiss={dismissPollingError}
        />
      )}

      {/* Active tunnel details popover */}
      {active && showDetails && url && (
        <TunnelDetails
          url={url}
          target={tunnelTarget}
          webhookId={webhookId}
          webhookError={webhookError}
          syncError={syncFailure?.message ?? null}
          syncStatusLink={syncFailure?.paypalSide === true}
          isPending={isPending}
          onClose={() => setShowDetails(false)}
          onStop={handleStop}
        />
      )}

      {/* Reconnecting popover — the process died and PayPal Emulator is respawning it */}
      {reconnecting && showDetails && (
        <TunnelReconnecting
          reconnectAttempt={tunnel.reconnectAttempt}
          isPending={isPending}
          onClose={() => setShowDetails(false)}
          onStop={handleStop}
        />
      )}

      {/* Error popover */}
      {error && showDetails && (
        <TunnelError
          error={error}
          isPending={isPending}
          onClose={() => setShowDetails(false)}
          onRetry={() => {
            dismissError();
            handleStart();
          }}
          onDismiss={dismissError}
        />
      )}
    </div>
  );
}
