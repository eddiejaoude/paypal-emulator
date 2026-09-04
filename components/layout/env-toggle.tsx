"use client";

import { useState, useTransition } from "react";
import { switchToSandbox, loadMockData, syncAll } from "@/app/actions/sync";
import { useToast } from "@/components/ui/toast";
import { Button } from "@/components/ui/button";

type Mode = "offline" | "sandbox" | "live";

interface Props {
  mode: Mode;
  /** True when the UI may flip Offline ⇄ Sandbox (creds set, not env-forced). */
  switchable: boolean;
  /** Why the toggle is locked, shown as a tooltip when not switchable. */
  lockReason?: string;
  /**
   * True when the environment the toggle would switch TO has never synced —
   * the switch then runs the first sync too, so the developer lands on their
   * data instead of empty dashboards.
   */
  targetNeverSynced?: boolean;
}

const DOT: Record<Mode, string> = {
  offline: "bg-violet-400",
  sandbox: "bg-green-400",
  live: "bg-red-400",
};
const TEXT: Record<Mode, string> = {
  offline: "text-violet-400",
  sandbox: "text-green-400",
  live: "text-red-400",
};
const LABEL: Record<Mode, string> = {
  offline: "Offline",
  sandbox: "Sandbox",
  live: "Live",
};

/**
 * The sidebar's environment control. When the mode is switchable it flips
 * Offline ⇄ Sandbox in one click. Switching is non-destructive — each
 * environment keeps its own database file, so Sandbox lands on its last-synced
 * state immediately (offer a Sync to refresh) and Offline shows its sample
 * data; neither wipes the other. The FIRST switch to a never-synced Sandbox
 * also runs the first sync, so one click lands on real data rather than empty
 * dashboards — and a failed first sync leaves the switch intact with an
 * inline error. When the mode is pinned (no credentials, or PAYPAL_ENVIRONMENT
 * forces it), it stays a read-only badge with a tooltip.
 *
 * Each switch confirms itself with a toast carrying an Undo, which flips
 * straight back and never syncs: non-destructive is not the same as
 * obviously reversible, and the badge that caused the change is a poor
 * advertisement for being the way out of it.
 */
export function EnvToggle({
  mode,
  switchable,
  lockReason,
  targetNeverSynced = false,
}: Props) {
  const toast = useToast();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);

  const target: Mode = mode === "offline" ? "sandbox" : "offline";
  const willSync = mode === "offline" && targetNeverSynced;

  /**
   * The flip itself. `firstSync` pulls sandbox's first batch so one click
   * lands on data instead of empty dashboards; Undo passes false — reversing
   * a switch must never fetch anything the developer didn't ask for, and on
   * the way back to Offline there is nothing to fetch at all.
   *
   * Returns false when the switch was refused, having set the inline error.
   */
  async function flip(to: Mode, firstSync: boolean): Promise<boolean> {
    if (to === "sandbox") {
      const res = await switchToSandbox();
      if (!res.success) {
        setError(res.error ?? "Switch failed");
        return false;
      }
      // The switch itself is on screen the moment the action returns — it
      // revalidated the dashboard layout — and the first sync below, which
      // can take a while, does not hold it up.
      window.dispatchEvent(new Event("paypal:synced"));
      if (firstSync) {
        setSyncing(true);
        const sync = await syncAll();
        if (!sync.success) {
          setError(
            `Switched to Sandbox, but the first sync failed: ` +
              `${sync.error ?? "unknown error"}. Retry with Sync in the header.`,
          );
        }
      }
    } else {
      await loadMockData();
    }
    // Nudge the sync chip + activity feed to re-fetch. The mode flip itself
    // is already on screen: both actions above revalidate (and broadcast).
    window.dispatchEvent(new Event("paypal:synced"));
    return true;
  }

  /**
   * One click still switches — the flip is non-destructive, so a confirm gate
   * in front of it would tax every deliberate switch to guard against the
   * accidental one. What was missing is the way BACK: the view changes
   * completely (sample data gone, the feed empty, the sync chip red on a
   * failed first sync) and the only reverse is the same badge, which reads as
   * the thing that just caused it. So the confirmation carries the reversal.
   *
   * `undoable` is false for the Undo itself: one step back, no ping-pong, and
   * no second sync.
   */
  function switchTo(to: Mode, { undoable }: { undoable: boolean }) {
    setError(null);
    startTransition(async () => {
      try {
        // Only the forward switch to a never-synced Sandbox syncs.
        if (
          !(await flip(to, undoable && to === "sandbox" && targetNeverSynced))
        )
          return;
        toast.success(
          undoable ? `Switched to ${LABEL[to]}` : `Restored ${LABEL[to]}`,
          undoable
            ? {
                action: {
                  label: "Undo",
                  run: () =>
                    switchTo(to === "sandbox" ? "offline" : "sandbox", {
                      undoable: false,
                    }),
                },
              }
            : undefined,
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : "Switch failed");
      } finally {
        setSyncing(false);
      }
    });
  }

  const badge = (
    <span
      data-testid="env-badge"
      className={`flex items-center gap-1.5 font-mono text-xs font-medium ${TEXT[mode]}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${DOT[mode]}`} />
      {LABEL[mode]}
    </span>
  );

  // Locked — read-only badge with an explanation. The reason is also rendered
  // as screen-reader text: a title attribute alone is invisible to keyboard
  // and assistive-tech users.
  if (!switchable) {
    return (
      <div
        className="flex items-center justify-between rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2"
        title={lockReason}
      >
        <span className="text-xs text-zinc-400">Environment</span>
        {lockReason && <span className="sr-only">{lockReason}</span>}
        {badge}
      </div>
    );
  }

  // Switching is non-destructive, so the badge is a one-click toggle — no
  // confirm gate; the confirmation toast carries the Undo instead. An inline
  // error appears if the switch is rejected.
  return (
    <div>
      <Button
        variant="ghost"
        size="none"
        data-testid="env-toggle"
        onClick={() => switchTo(target, { undoable: true })}
        disabled={isPending}
        title={
          willSync
            ? "Switch to Sandbox and pull your data (first sync)"
            : `Switch to ${LABEL[target]}`
        }
        className="group w-full justify-between rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2 hover:border-zinc-600 disabled:opacity-60"
      >
        <span className="text-xs text-zinc-400">
          {syncing
            ? "First sync…"
            : isPending
              ? `Switching to ${LABEL[target]}…`
              : willSync
                ? "Switch & sync"
                : "Environment"}
        </span>
        <span className="flex items-center gap-2">
          {badge}
          <span
            aria-hidden
            className="text-[11px] text-zinc-400 transition-colors group-hover:text-zinc-300"
          >
            ⇄
          </span>
        </span>
      </Button>
      {error && <p className="mt-1.5 text-[11px] text-red-400">{error}</p>}
    </div>
  );
}
