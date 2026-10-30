"use client";

/**
 * The dashboard's top bar: search, the sandbox switcher, the sync chip, the
 * forward-target chip, the relay toggle and the MCP toggle — each its own
 * module in this directory — plus the SSE stream that re-renders the
 * dashboard's server components. All six controls are seeded by server-read
 * state handed down from app/dashboard/layout.tsx (#94). Below 1280px the
 * last four sit behind one "Status" disclosure (status-group.tsx, #1206).
 */

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  CommandPalette,
  IconSearch,
} from "@/components/layout/command-palette";
import type { ForwardTargetHealth } from "@/lib/forward-target";
import type { SyncStatus } from "@/lib/sync-status";
import { SyncIndicator } from "@/components/layout/header/sync-indicator";
import { McpToggle } from "@/components/layout/header/mcp-toggle";
import { NavDrawerTrigger } from "@/components/layout/nav-drawer";
import { useCommandShortcut } from "@/lib/use-command-shortcut";
import type { TunnelState } from "@/types";
import type { PollerState } from "@/lib/poller";
import { Button } from "@/components/ui/button";
import { AppIndicator } from "@/components/layout/header/forward-target-chip";
import { TunnelToggle } from "@/components/layout/header/tunnel-toggle";
import { ChaosChip } from "@/components/layout/header/chaos-chip";
import type { ChaosSettings } from "@/lib/chaos";
import { SandboxSwitcher } from "@/components/layout/header/sandbox-switcher";
import type { CredentialProfileSummary } from "@/lib/credential-profiles";
import { RecordingChip } from "@/components/layout/header/recording-chip";
import { StatusGroup } from "@/components/layout/header/status-group";
import {
  parseTransferData,
  streamUrl,
  PAYPAL_EMULATOR_TRANSFER_EVENT,
  PAYPAL_EMULATOR_TRANSFER_SSE,
} from "@/lib/paypal-emulator-stream";

// ─── Header ───────────────────────────────────────────────────────────────────

export function Header({
  initialMcpEnabled = false,
  mcpPinned = false,
  initialTunnel,
  initialPolling,
  tunnelTarget,
  initialSyncStatus,
  initialForwardTarget,
  initialChaos,
  recording,
  profiles,
  offline,
  offlinePinned,
  liveVersion,
}: {
  /** Server-read MCP flag — saves the toggle a mount fetch and a pop-in. */
  initialMcpEnabled?: boolean;
  /** PAYPAL_EMULATOR_MCP=1: the toggle shows the pin instead of a disable button. */
  mcpPinned?: boolean;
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
  /**
   * The origin the tunnel forwards to (lib/tunnel.ts `getTunnelTarget`), so
   * the popover names what cloudflared dials rather than a literal (#1020).
   */
  tunnelTarget: string;
  initialSyncStatus: SyncStatus;
  initialForwardTarget: ForwardTargetHealth;
  /**
   * The chaos settings, read server-side with the rest of the toolbar's
   * state. The chip is a warning about a setting, not live data, so it comes
   * down this same path rather than polling for itself (#40).
   */
  initialChaos: ChaosSettings;
  /**
   * The open journey recording, server-read like the rest (#523). The chip
   * renders nothing without one, so the toolbar says "recording is on" only
   * while it actually is.
   */
  recording: { id: string; startedAt: string } | null;
  /**
   * Every stored sandbox profile, in the order they were added — the switcher
   * beside the search box. Summaries, so the whole list can cross to the
   * client: a masked client id and no secret at all (#274).
   */
  profiles: CredentialProfileSummary[];
  /**
   * Which database the dashboard behind this toolbar is actually reading, and
   * whether the environment pins it. The switcher needs both: offline it can
   * only say what a selection WILL mean, because the mode resolver answers
   * offline before it reads the active profile (lib/state-store.ts
   * `envForDataSource`). Server-read like everything else here, so the note
   * is right in the first paint.
   */
  offline: boolean;
  offlinePinned: boolean;
  /**
   * The server's live version when this page was requested, stamped by the
   * proxy before anything rendered (#1067). The stream compares it on
   * connect and sends the refresh this tab missed while it was not yet
   * listening.
   */
  liveVersion: string;
}) {
  const router = useRouter();
  const [searchOpen, setSearchOpen] = useState(false);
  // The FIRST render's version, kept: the header outlives every client
  // navigation and refresh, and a new prop must not reopen the stream. The
  // browser reconnects to this same URL, which errs towards one extra
  // refresh after a reconnect, never towards a missed one.
  const [streamSince] = useState(liveVersion);

  const openSearch = useCallback(() => setSearchOpen(true), []);
  const closeSearch = useCallback(() => setSearchOpen(false), []);
  const toggleSearch = useCallback(() => setSearchOpen((o) => !o), []);

  // ⌘K / Ctrl+K. The hook owns the listener and reports it live, and the
  // trigger below publishes that as `data-hydrated` — the point from which
  // both ways in actually work (#135).
  const shortcutLive = useCommandShortcut(toggleSearch);

  // SSE — re-render server components whenever a webhook or UI refresh signal
  // arrives. Debounced: one PayPal action often delivers several events in a
  // burst (ORDER.APPROVED + CAPTURE.COMPLETED + SALE.COMPLETED), and each
  // refresh re-renders the whole layout + page — collapse a burst into one.
  // The URL carries the version this page was rendered at, so a change that
  // landed before the stream was listening still arrives as a frame (#1067).
  useEffect(() => {
    const es = new EventSource(streamUrl(streamSince));
    let timer: ReturnType<typeof setTimeout> | null = null;
    es.onmessage = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        router.refresh();
        // Let SyncIndicator know to re-fetch its status (covers loadMockData + all sync ops)
        window.dispatchEvent(new Event("paypal:synced"));
      }, 300);
    };
    // The typed half of the same stream (#523): named "transfer" frames carry
    // a PayPalEmulatorTransferEvent the motion layer listens for as "paypal-emulator:transfer".
    // Kept off onmessage entirely — the refresh contract above is unchanged,
    // and a generic frame never becomes a transfer by inference.
    es.addEventListener(PAYPAL_EMULATOR_TRANSFER_SSE, (event) => {
      const detail = parseTransferData((event as MessageEvent).data);
      if (detail) {
        window.dispatchEvent(
          new CustomEvent(PAYPAL_EMULATOR_TRANSFER_EVENT, { detail }),
        );
      }
    });
    es.onerror = () => {}; // browser reconnects automatically after ~3 s
    return () => {
      if (timer) clearTimeout(timer);
      es.close();
    };
  }, [router, streamSince]);

  return (
    <>
      {/* Below 1280px the four status chips (sync, forward target, relay,
          MCP) sit behind one "Status" button (status-group.tsx, #1206): with
          a forward target set they no longer fit in one row below about
          1230px, and the bar grew from 56px to 91px. With them collapsed the
          bar is one 56px row (min-h-14) from 1024px up, and from 1280px up
          the chips are inline as they always were.

          Deliberately NOT a horizontal scroller: every chip here opens an
          absolutely positioned popover, which an overflow container would
          clip, and the Status panel has no overflow-hidden for the same
          reason. Wrapping stays enabled at every width, for what is left
          beside the drawer trigger below md — before it, a 768px window
          pushed the MCP toggle 12px past the viewport and the shell's
          overflow-hidden cut it off.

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

        {/* Right: search, identity, warnings, then the status chips. A test
            id because a row of controls has no role to select it by. */}
        <div
          data-testid="header-controls"
          className="flex flex-wrap items-center justify-end gap-2"
        >
          {/* Search trigger */}
          <Button
            variant="ghost"
            size="none"
            data-hydrated={shortcutLive ? "true" : "false"}
            onClick={openSearch}
            className="toolbar-chip h-11 gap-2 rounded-md border border-zinc-800 bg-zinc-900 px-3 text-xs hover:border-zinc-700 md:h-auto md:py-1.5"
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
          </Button>

          {/* Which sandbox app PayPal Emulator is authenticated as, and the "+" every
              "add a sandbox with + in the header" sentence points at. First in
              the chip row: it is the identity the rest of them are about. */}
          <SandboxSwitcher
            profiles={profiles}
            offline={offline}
            offlinePinned={offlinePinned}
          />

          {/* Chaos warning — renders nothing at all unless chaos is on */}
          <ChaosChip chaos={initialChaos} />

          {/* Journey recording — likewise absent unless a recording is open,
              but while one is it must not leave the toolbar (#523) */}
          <RecordingChip recording={recording} />

          {/* The status chips, inline from 1280px and behind "Status" below.
              Warnings and identity stay outside the group at every width. */}
          <StatusGroup>
            {/* Sync status indicator */}
            <SyncIndicator initialStatus={initialSyncStatus} />

            {/* App reachability indicator */}
            <AppIndicator initial={initialForwardTarget} />

            {/* Tunnel toggle */}
            <TunnelToggle
              initialTunnel={initialTunnel}
              initialPolling={initialPolling}
              tunnelTarget={tunnelTarget}
            />

            {/* MCP endpoint toggle */}
            <McpToggle initialEnabled={initialMcpEnabled} pinned={mcpPinned} />
          </StatusGroup>
        </div>
      </header>

      {/* Command palette */}
      {searchOpen && <CommandPalette onClose={closeSearch} />}
    </>
  );
}
