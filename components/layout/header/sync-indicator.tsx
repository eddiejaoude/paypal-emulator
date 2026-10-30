"use client";

import { SYNC_DATA_TYPE_LABEL } from "@/lib/sync-data-types";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Button, type ButtonVariant } from "@/components/ui/button";
import { IconClock, IconRefresh } from "@/components/layout/header/icons";
import { IconX } from "@/components/ui/icons";
import {
  enterSandboxSnapshot,
  reloadSamples,
  switchToSandbox,
  syncAll,
  syncDataType,
  syncDueOnResume,
  type SyncResult,
} from "@/app/actions/sync";
import { mintNewToken } from "@/app/actions/credentials";
import {
  ENTER_SNAPSHOT_ACTION,
  LEAVE_SNAPSHOT_ACTION,
  MODE_CONTROL_LABEL,
  MODE_LABEL,
  OFFLINE_PIN_HINT,
  MINT_TOKEN_ACTION,
  RELOAD_SAMPLES_ACTION,
  SNAPSHOT_LABEL,
  SWITCH_AND_SYNC_ACTION,
  SYNC_JOINED_NOTICE,
  SYNC_SANDBOX_ACTION,
  SYNC_STATE_LABEL,
  snapshotRefusal,
  syncFailureNotice,
} from "@/lib/mode-copy";
import { ADD_SANDBOX_HINT } from "@/lib/setup-credentials";
import { useOutsideClick } from "@/lib/use-outside-click";
import { settledFocusIsFree } from "@/components/ui/use-server-action";
import { fmtRelativeTime } from "@/lib/format";
import type { SyncStatus } from "@/lib/sync-status";
import type { SyncDataType } from "@/lib/sync-store";
import { dueResumeTypes } from "@/lib/sync-data-types";
import { useHeaderStatusAttention } from "@/components/layout/header/status-group";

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

const TYPE_SUB: Record<SyncDataType, string> = {
  transactions: "Payments from Transaction Search",
  plans: "Billing plans (subscriber count not available)",
  webhook_endpoints: "Registered PayPal webhook URLs",
  // Honest: sync only checks how many delivery records PayPal lists — the
  // records themselves stay on PayPal and are NOT stored locally.
  webhook_events: "Checked on PayPal at sync: not stored locally",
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
  // "snapshot" while entering or leaving the sandbox snapshot, "mint" while
  // ending and re-minting the token: every button waits, but the chip must
  // not claim a sync is running when none is.
  const [syncing, setSyncing] = useState<
    SyncDataType | "all" | "snapshot" | "mint" | null
  >(null);
  /**
   * What the panel has to say about the last action: an outright failure, or
   * a PARTIAL sync, which is neither silent nor red. A full sync attempts
   * every data type independently, so "three landed, webhook events did not"
   * is a real outcome and the only place the developer can read it. `ok` is
   * a minted token that carries the reporting scope (#1024).
   */
  const [banner, setBanner] = useState<{
    tone: "error" | "warn" | "ok";
    text: string;
  } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // ── Fetch sync status ──────────────────────────────────────────────────────

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch("/api/paypal-emulator/sync-status");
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

  // Offline = the local emulator is answering, so the rows on screen are the
  // sample set. Its own (non-green) treatment, so it is never mistaken for a
  // fresh sync.
  const offline = status.mode === "offline";
  // The sandbox snapshot (#292): the sandbox app's own rows, with every sync
  // refused. The panel's one action is then the way back online.
  const snapshot = status.snapshot;
  // The two things that decide whether leaving the emulator is possible.
  const hasProfiles = status.hasProfiles;
  const pinned = status.offlinePinned;

  // ONE condition decides both the label and the click, and it asks the only
  // question that matters: is there anywhere to go but the emulator? Both
  // locks answer it — the pin, and having nothing stored — because under
  // either one `syncAll()` cannot reach PayPal, and a button that named
  // PayPal while `syncAll()` quietly reseeded the samples reported that
  // reseed as a successful sync.
  const reloadingSamples = offline && (pinned || !hasProfiles);

  // ── Resume: refresh what is due when this tab comes back ───────────────────

  // PayPal Emulator calls PayPal on its own only where a manual sync would reach
  // PayPal without leaving anything: not on the emulator (by choice or by
  // PAYPAL_EMULATOR_OFFLINE=1), not with no sandbox profile stored, and not in the
  // sandbox snapshot, which refuses every sync (#292). All four are on the
  // status this chip already holds; `offline` covers the first two and is
  // set whenever the third is, but each is named so a reader does not have
  // to know that (#334).
  const resumeRefused = offline || pinned || !hasProfiles || snapshot;
  // Read at event time, so the listener below is not re-attached (and the
  // mount check not re-run) every time the 60s tick replaces the status.
  const statusRef = useRef(status);
  useEffect(() => {
    statusRef.current = status;
  });

  // No timer. A tab that is hidden makes no PayPal call at all; one that
  // becomes visible, or mounts visible, asks the server to refresh the types
  // that are due, and only when its own copy of the status says something
  // is. The server re-checks against the stored timestamps and runs through
  // the single-flight guard, which is what makes a type sync once when
  // several tabs come back, not once per tab (app/actions/sync.ts,
  // syncDueOnResume). Same visibility pattern as the Activity seen-marker
  // (components/dashboard/seen-marker.tsx).
  useEffect(() => {
    if (resumeRefused) return;
    async function resume() {
      if (document.visibilityState !== "visible") return;
      const current = statusRef.current;
      if (
        dueResumeTypes(current.meta, current.resumeDueMs, Date.now()).length ===
        0
      ) {
        return;
      }
      try {
        const result = await syncDueOnResume();
        if (result.synced.length > 0 || result.failures) await fetchStatus();
      } catch {
        // Nobody asked for this sync, so there is no one to tell: a failed
        // run is in Sync History, and the type stays stale on the chip.
      }
    }
    // The mount check waits for the document to finish loading. A sync that
    // changed rows refreshes the route, and a refresh that lands while the
    // page is still streaming in competes with its first render: on the
    // production build that left a second, hidden copy of the page's
    // content in the DOM. Nothing about an automatic refresh is urgent
    // enough to race the page the developer just opened.
    function onLoad() {
      void resume();
    }
    if (document.readyState === "complete") void resume();
    else window.addEventListener("load", onLoad, { once: true });
    function onVisibilityChange() {
      void resume();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("load", onLoad);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [resumeRefused, fetchStatus]);

  // ── Sync handlers ──────────────────────────────────────────────────────────

  /**
   * What a finished manual sync has to say in the panel, if anything: a
   * failure, a partial run, or that it joined a run already in progress
   * (a second tab, or an agent's MCP `sync`) rather than starting its own.
   */
  function reportSync(result: SyncResult) {
    const notice = syncFailureNotice(result);
    if (notice) {
      setBanner({ tone: result.success ? "warn" : "error", text: notice });
    } else if (result.joined) {
      setBanner({ tone: "warn", text: SYNC_JOINED_NOTICE });
    }
  }

  async function handleSyncAll() {
    setSyncing("all");
    setBanner(null);
    const result: SyncResult = reloadingSamples
      ? await reloadSamples()
      : await syncAll("manual");
    setSyncing(null);
    // Success and failure are not the only two answers any more: a run that
    // lost one type wrote the other three, and staying quiet about it would
    // leave one stale data type on screen under a green chip.
    reportSync(result);
    await fetchStatus();
  }

  async function handleSyncType(type: SyncDataType) {
    setSyncing(type);
    setBanner(null);
    const result = await syncDataType(type, "manual");
    setSyncing(null);
    reportSync(result);
    await fetchStatus();
  }

  /**
   * Enter or leave the sandbox snapshot. Neither one syncs: entering keeps
   * the rows already stored, and leaving only points PayPal Emulator back at PayPal,
   * so the next sync stays the developer's own click. `paypal:synced` is the
   * nudge every other mode switch sends, so the activity feed and this chip
   * re-read the state they render.
   *
   * `syncing` clears only after the status is re-read, so the render that
   * re-enables the buttons is the one that already shows the new state: the
   * focus restore below then lands on the button that is actually there.
   */
  async function handleSnapshot(enter: boolean) {
    snapshotPressed.current = true;
    setSyncing("snapshot");
    setBanner(null);
    const result = enter
      ? await enterSandboxSnapshot()
      : await switchToSandbox();
    if (!result.success) {
      setBanner({
        tone: "error",
        text:
          result.error ??
          `PayPal Emulator could not ${enter ? "open" : "leave"} the ${SNAPSHOT_LABEL.toLowerCase()}. Try again.`,
      });
    }
    window.dispatchEvent(new Event("paypal:synced"));
    await fetchStatus();
    setSyncing(null);
  }

  /**
   * The snapshot buttons disable themselves while their action runs, and the
   * browser takes focus off a control the moment it is disabled; entering or
   * leaving then swaps one button for the other. A keyboard user was left on
   * `body` either way (measured in the #292 keyboard pass). So once
   * `syncing` clears, and only when the disable is what dropped focus (the
   * rule every action row shares, `settledFocusIsFree` in
   * use-server-action.ts), focus goes to whichever snapshot button the panel
   * now shows, which is the next step from here in both states.
   */
  const snapshotPressed = useRef(false);
  const snapshotButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (syncing || !snapshotPressed.current) return;
    snapshotPressed.current = false;
    if (!settledFocusIsFree(snapshotButton.current)) return;
    snapshotButton.current?.focus();
  }, [syncing]);

  /**
   * MINT_TOKEN_ACTION (#1024): end the token PayPal keeps handing this
   * sandbox app and mint a new one. The answer lands in the banner, green
   * when the new token carries the reporting scope and amber when it still
   * does not, since then the feature really is off.
   */
  async function handleMintToken() {
    mintPressed.current = true;
    setSyncing("mint");
    setBanner(null);
    const result = await mintNewToken();
    setBanner(
      result.success
        ? {
            tone: result.scopeGranted ? "ok" : "warn",
            text: result.message ?? "",
          }
        : {
            tone: "error",
            text:
              result.error ??
              `PayPal Emulator could not mint a new token. Press "${MINT_TOKEN_ACTION}" again.`,
          },
    );
    await fetchStatus();
    setSyncing(null);
  }

  /**
   * Disabling the mint button while it runs takes focus off it, and a token
   * that now carries the scope removes it altogether. Once `syncing` clears,
   * and only when that is what dropped focus, it goes back to the mint
   * button when it is still there, otherwise to the sync button: syncing
   * again is the next step with a scoped token.
   */
  const mintPressed = useRef(false);
  const mintButton = useRef<HTMLButtonElement>(null);
  const syncAllButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (syncing || !mintPressed.current) return;
    mintPressed.current = false;
    const target = mintButton.current ?? syncAllButton.current;
    if (!settledFocusIsFree(target)) return;
    target?.focus();
  }, [syncing]);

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

  const chipState = offline ? "mock" : snapshot ? "stale" : globalStatus;
  // The red "never" face, so the collapsed Status button counts it while
  // this chip is hidden behind it (#1206). The samples' violet is not a
  // failure and is not counted.
  useHeaderStatusAttention("sync", chipState === "never");

  // Find the most recent sync timestamp across all types for the chip label
  const mostRecent =
    status.meta
      .filter((m) => m.lastSynced !== null)
      .sort(
        (a, b) =>
          new Date(b.lastSynced!).getTime() - new Date(a.lastSynced!).getTime(),
      )[0]?.lastSynced ?? null;

  // The same flag the click reads, so the promise and the action cannot
  // drift. The switching label names the MODE CHANGE, not only the data: a
  // developer demoing off sample data has to see that the click leaves the
  // emulator before pressing it.
  const offlineActionLabel = reloadingSamples
    ? RELOAD_SAMPLES_ACTION
    : SWITCH_AND_SYNC_ACTION;

  // Why the emulator is the only option, when it is. Rendered in the panel
  // under the action, because "Reload samples" on its own looks like a choice
  // rather than the only thing this button can still do.
  const lockNote = !offline
    ? null
    : pinned
      ? OFFLINE_PIN_HINT
      : !hasProfiles
        ? `No sandbox app is stored, so there is nothing to switch to. Add one ${ADD_SANDBOX_HINT}.`
        : null;

  const chipLabel =
    syncing === "all"
      ? SYNC_STATE_LABEL.syncing
      : offline
        ? SYNC_STATE_LABEL.offline
        : snapshot
          ? SYNC_STATE_LABEL.snapshot
          : globalStatus === "never"
            ? SYNC_STATE_LABEL.never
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
            ? `${MODE_LABEL.offline}: the dashboard is showing PayPal Emulator's sample data, not your sandbox. Click to manage.`
            : snapshot
              ? `${SNAPSHOT_LABEL}, synced ${fmtRelativeTime(mostRecent).toLowerCase()}. PayPal Emulator makes no PayPal calls. Click to go back online.`
              : globalStatus === "never"
                ? `${MODE_LABEL.sandbox}: nothing synced yet. Click to sync`
                : globalStatus === "stale"
                  ? "Some sandbox data types not synced or stale. Click to manage"
                  : "All sandbox data synced recently · click to manage"
        }
        className="toolbar-chip font-medium disabled:opacity-70"
      >
        <IconRefresh
          className={syncing === "all" ? "animate-spin" : undefined}
        />
        {chipLabel}
      </Button>

      {/* ── Dropdown panel ───────────────────────────────────────────────── */}
      {/* Capped to the viewport and scrolled within: the mint block (#1024)
          and a long sync error together pushed the error past the bottom of
          a 720px window, where nothing could reach it. */}
      {open && (
        <div className="overlay-enter absolute right-0 top-full z-50 mt-2 max-h-[calc(100dvh-4.5rem)] w-[340px] overflow-y-auto rounded-lg border border-zinc-700 bg-zinc-900 shadow-2xl">
          {/* Header */}
          <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
            {/* The panel answers both questions — where the data comes from,
                and when it was last pulled — so the heading names both. */}
            <p className="text-xs font-semibold text-zinc-200">
              Data source &amp; sync
            </p>
            <Button
              variant="ghost"
              size="none"
              onClick={() => setOpen(false)}
              aria-label="Close sync details"
            >
              <IconX size={11} />
            </Button>
          </div>

          {/* On the emulator this row answers "where is this data from?" and
              its button is a MODE change; on the sandbox it answers "how old
              is it?" and its button is a refresh. Both say which. */}
          <div className="border-b border-zinc-800 px-4 py-3">
            {snapshot ? (
              /* The sandbox snapshot (#292): where the rows are from, how old
                 they are, and the one control that leaves. Stacked like the
                 emulator row, because the note under it is a sentence. */
              <div className="flex flex-col gap-2">
                <div className="min-w-0">
                  <p className="text-xs text-zinc-400">{SNAPSHOT_LABEL}</p>
                  <p className="mt-0.5 text-sm font-medium text-zinc-200">
                    Last synced {fmtRelativeTime(mostRecent).toLowerCase()}
                  </p>
                </div>
                <Button
                  variant="ok"
                  ref={snapshotButton}
                  onClick={() => void handleSnapshot(false)}
                  disabled={!!syncing}
                  title={`Point PayPal Emulator back at PayPal's sandbox. Nothing syncs until you click ${SYNC_SANDBOX_ACTION}.`}
                  className="w-full justify-center font-medium"
                >
                  {LEAVE_SNAPSHOT_ACTION}
                </Button>
                <p className="text-[11px] leading-snug text-amber-300/90">
                  PayPal Emulator is showing this sandbox app&apos;s last-synced
                  data and makes no PayPal calls. Actions that call PayPal or
                  change data are off. Going back online syncs nothing.
                </p>
              </div>
            ) : (
              <>
                {/* Stacked on the emulator, side-by-side on the sandbox: the
                    emulator action is a sentence, and beside it a 340px panel
                    left ~110px for the value — four wrapped lines. */}
                <div
                  className={
                    offline
                      ? "flex flex-col gap-2"
                      : "flex items-center justify-between gap-3"
                  }
                >
                  <div className="min-w-0">
                    <p className="text-xs text-zinc-400">
                      {offline ? MODE_CONTROL_LABEL : "Last sandbox sync"}
                    </p>
                    <p className="mt-0.5 text-sm font-medium text-zinc-200">
                      {offline
                        ? `${MODE_LABEL.offline} · sample data`
                        : fmtRelativeTime(mostRecent)}
                    </p>
                  </div>
                  <Button
                    ref={offline ? undefined : syncAllButton}
                    variant={offline && !reloadingSamples ? "ok" : "primary"}
                    onClick={handleSyncAll}
                    disabled={!!syncing}
                    title={
                      reloadingSamples
                        ? "Reseed the emulator's sample dataset. PayPal Emulator stays on the local emulator."
                        : offline
                          ? `Leave the ${MODE_LABEL.offline.toLowerCase()}, point PayPal Emulator at PayPal's sandbox as the selected sandbox app, and sync.`
                          : "Sync every data type from PayPal's sandbox"
                    }
                    className={
                      offline
                        ? "w-full justify-center font-medium"
                        : "flex-shrink-0 font-medium"
                    }
                  >
                    <IconRefresh
                      className={syncing === "all" ? "animate-spin" : undefined}
                    />
                    {syncing === "all"
                      ? SYNC_STATE_LABEL.syncing
                      : offline
                        ? offlineActionLabel
                        : SYNC_SANDBOX_ACTION}
                  </Button>
                </div>
                {/* What the button is about to do to the MODE, before it is
                    pressed — or why the emulator is the only option left. */}
                {offline && !reloadingSamples && (
                  <p className="mt-2 text-[11px] leading-snug text-violet-300/90">
                    This leaves the {MODE_LABEL.offline.toLowerCase()} and syncs
                    as the sandbox app selected in the header. Your sample data
                    stays in the emulator&apos;s own database. Switch back any
                    time from {MODE_CONTROL_LABEL} in the sidebar.
                  </p>
                )}
                {lockNote && (
                  <p
                    data-testid="sync-lock-note"
                    className="mt-2 text-[11px] leading-snug text-violet-300/90"
                  >
                    {lockNote}
                  </p>
                )}
                {/* The way into the sandbox snapshot (#292): only on the
                    sandbox, and only once something has been synced, because
                    a snapshot of nothing would read as an empty account. */}
                {!offline && globalStatus !== "never" && (
                  <div className="mt-3 border-t border-zinc-800 pt-3">
                    <Button
                      size="sm"
                      ref={snapshotButton}
                      onClick={() => void handleSnapshot(true)}
                      disabled={!!syncing}
                      className="w-full justify-center font-medium"
                    >
                      {ENTER_SNAPSHOT_ACTION}
                    </Button>
                    <p className="mt-2 text-[11px] leading-snug text-zinc-400">
                      Keep browsing this sandbox app&apos;s synced data with no
                      network. Actions that call PayPal or change data are off
                      until you go back online.
                    </p>
                  </div>
                )}
              </>
            )}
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
                        {SYNC_DATA_TYPE_LABEL[m.dataType]}
                      </p>
                      <p className="text-[10px] text-zinc-400 truncate">
                        {m.recordCount > 0
                          ? m.dataType === "webhook_events"
                            ? `${m.recordCount} on PayPal · `
                            : `${m.recordCount} records · `
                          : ""}
                        {offline
                          ? SYNC_STATE_LABEL.offline
                          : fmtRelativeTime(m.lastSynced)}
                      </p>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    onClick={() => void handleSyncType(m.dataType)}
                    disabled={!!syncing || offline || snapshot}
                    title={
                      offline
                        ? `Per-type sync needs PayPal's sandbox: PayPal Emulator is on the ${MODE_LABEL.offline.toLowerCase()}`
                        : snapshot
                          ? snapshotRefusal("Syncing")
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

          {/* The token PayPal keeps handing this app lacks the reporting
              scope (#1024): the sync error says why, and this is the one
              control that ends it before it expires. */}
          {status.reportingScopeRefused && !offline && !snapshot && (
            <div
              data-testid="reporting-scope-refused"
              className="border-t border-zinc-800 px-4 py-3"
            >
              <p className="text-[11px] leading-snug text-amber-300/90">
                This app&apos;s token lacks the reporting scope. Turned
                Transaction Search on since it was minted? End it now instead of
                waiting up to nine hours.
              </p>
              <Button
                size="sm"
                ref={mintButton}
                onClick={() => void handleMintToken()}
                disabled={!!syncing}
                title="Ask PayPal to end the token it keeps handing this sandbox app, then mint a new one"
                className="mt-2 w-full justify-center font-medium"
              >
                {syncing === "mint"
                  ? "Minting a new token…"
                  : MINT_TOKEN_ACTION}
              </Button>
            </div>
          )}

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
              Settings <span aria-hidden="true">→</span>
            </Link>
          </div>

          {/* What the last action left to say — readable size, in full: the
              panel itself scrolls within the viewport, so the text needs no
              scroll box of its own, which no keyboard could reach (axe
              scrollable-region-focusable, measured on #1024's audit).
              Amber for a partial sync: red would report the three data types
              that DID land as a failure, and colour is not the only carrier
              either way, since the text names the types. */}
          {banner && (
            <div
              className={
                banner.tone === "error"
                  ? "border-t border-red-900/40 bg-red-950/20 px-4 py-2.5"
                  : banner.tone === "ok"
                    ? "border-t border-emerald-900/40 bg-emerald-950/20 px-4 py-2.5"
                    : "border-t border-amber-900/40 bg-amber-950/20 px-4 py-2.5"
              }
            >
              <p
                role={banner.tone === "error" ? "alert" : "status"}
                aria-live={banner.tone === "error" ? "assertive" : "polite"}
                className={
                  banner.tone === "error"
                    ? "break-words text-xs leading-relaxed text-red-400"
                    : banner.tone === "ok"
                      ? "break-words text-xs leading-relaxed text-emerald-300"
                      : "break-words text-xs leading-relaxed text-amber-300"
                }
              >
                {banner.text}
              </p>
              <Button
                variant="link"
                size="none"
                onClick={() => setBanner(null)}
                className={
                  banner.tone === "error"
                    ? "mt-1.5 text-xs text-red-500 hover:text-red-400"
                    : banner.tone === "ok"
                      ? "mt-1.5 text-xs text-emerald-400 hover:text-emerald-300"
                      : "mt-1.5 text-xs text-amber-400 hover:text-amber-300"
                }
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
