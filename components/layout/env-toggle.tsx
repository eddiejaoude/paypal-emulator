"use client";

import { useState, useTransition } from "react";
import { switchToSandbox, loadMockData, syncAll } from "@/app/actions/sync";
import { useToast } from "@/components/ui/toast";
import { Button } from "@/components/ui/button";
import {
  describeSyncPartial,
  MODE_CONTROL_LABEL,
  MODE_LABEL,
  SNAPSHOT_LABEL,
  SYNC_SANDBOX_ACTION,
  type PayPalEmulatorMode,
} from "@/lib/mode-copy";

interface Props {
  mode: PayPalEmulatorMode;
  /**
   * True when the UI may flip Local emulator ⇄ PayPal sandbox (a sandbox app
   * is stored, and PAYPAL_EMULATOR_OFFLINE does not pin the emulator).
   */
  switchable: boolean;
  /** Why the control is locked. Rendered as text, not only as a tooltip. */
  lockReason?: string;
  /**
   * True when the environment the toggle would switch TO has never synced —
   * the switch then runs the first sync too, so the developer lands on their
   * data instead of empty dashboards.
   */
  targetNeverSynced?: boolean;
  /**
   * True in the sandbox snapshot (#292). The badge names the snapshot rather
   * than "PayPal sandbox", which would claim the calls the snapshot refuses;
   * the layout passes it locked, with the way out as the reason.
   */
  snapshot?: boolean;
}

const DOT: Record<PayPalEmulatorMode, string> = {
  offline: "bg-violet-400",
  sandbox: "bg-green-400",
};
const TEXT: Record<PayPalEmulatorMode, string> = {
  offline: "text-violet-400",
  sandbox: "text-green-400",
};

/**
 * The sidebar's API-target control: WHERE PayPal Emulator sends PayPal requests. The
 * header chip picks WHICH sandbox app authenticates one; this picks whether a
 * request reaches PayPal at all. So the heading names the question and the
 * value names what answers a call — the Local emulator, or the PayPal
 * sandbox.
 *
 * Switching is non-destructive: each target has its own database file, so the
 * sandbox lands on its last-synced state and the emulator on its samples,
 * and neither wipes the other. The FIRST switch to a never-synced sandbox
 * also runs that sync, so one click lands on data rather than empty pages; a
 * failed first sync leaves the switch intact with an inline error.
 *
 * Locked (no stored app, or PAYPAL_EMULATOR_OFFLINE), the reason is VISIBLE text
 * rather than a tooltip: it is an instruction — remove a variable and
 * restart, or go and add an app — and an unseen instruction explains nothing.
 *
 * Each switch raises a toast carrying an Undo, which flips straight back and
 * never syncs.
 */
export function EnvToggle({
  mode,
  switchable,
  lockReason,
  targetNeverSynced = false,
  snapshot = false,
}: Props) {
  const toast = useToast();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);

  const target: PayPalEmulatorMode = mode === "offline" ? "sandbox" : "offline";
  const willSync = mode === "offline" && targetNeverSynced;

  /**
   * The flip itself. `firstSync` pulls sandbox's first batch so one click
   * lands on data instead of empty dashboards; Undo passes false — reversing
   * a switch must never fetch anything the developer didn't ask for, and on
   * the way back to the emulator there is nothing to fetch at all.
   *
   * Returns false when the switch was refused, having set the inline error.
   */
  async function flip(
    to: PayPalEmulatorMode,
    firstSync: boolean,
  ): Promise<boolean> {
    if (to === "sandbox") {
      const res = await switchToSandbox();
      if (!res.success) {
        setError(res.error ?? "Switch failed");
        return false;
      }
      // The switch is NOT on screen yet. Next resolves the action before it
      // commits the layout the action revalidated, and that commit is a
      // transition update made inside this one (`switchTo` runs `flip` in
      // `startTransition`), so React holds it until this whole function
      // settles: with `firstSync`, the badge keeps naming the emulator until
      // the first sync below returns (#934; the ordering is shown in
      // tests/component/settings-sync-restore.test.tsx).
      window.dispatchEvent(new Event("paypal:synced"));
      if (firstSync) {
        setSyncing(true);
        // PayPal Emulator's call, not one the developer asked for: they asked for a
        // mode, so Sync History records this first sync as automatic.
        const sync = await syncAll("auto");
        if (!sync.success) {
          setError(
            `Switched to the ${MODE_LABEL.sandbox}, but the first sync ` +
              `failed: ${sync.error ?? "unknown error"}. Retry with ` +
              `${SYNC_SANDBOX_ACTION} in the header's sync menu.`,
          );
        } else if (sync.failures && sync.failures.length > 0) {
          // The first sync attempts every type independently, so it can leave
          // the switch working and one dashboard empty. Reported as its own
          // sentence: the switch itself succeeded, which the failure copy
          // above would deny.
          setError(
            `Switched to the ${MODE_LABEL.sandbox} and synced. ` +
              describeSyncPartial(sync.failures),
          );
        }
      }
    } else {
      await loadMockData();
    }
    // Nudge the sync chip + activity feed to re-fetch. The mode flip commits
    // with this transition, once this function returns (see above).
    window.dispatchEvent(new Event("paypal:synced"));
    return true;
  }

  /**
   * A confirm gate would tax every deliberate switch to guard the accidental
   * one, so the confirmation carries the reversal instead — the view changes
   * completely and the only way back is the control that caused it.
   *
   * `undoable` is false for the Undo itself: one step back, no ping-pong and
   * no second sync.
   */
  function switchTo(
    to: PayPalEmulatorMode,
    { undoable }: { undoable: boolean },
  ) {
    setError(null);
    startTransition(async () => {
      try {
        // Only the forward switch to a never-synced sandbox syncs.
        if (
          !(await flip(to, undoable && to === "sandbox" && targetNeverSynced))
        )
          return;
        toast.success(
          undoable
            ? `Switched to the ${MODE_LABEL[to]}`
            : `Restored the ${MODE_LABEL[to]}`,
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

  // Both labels are two words, so `whitespace-nowrap`; 11px rather than 12px
  // because the badge shares one 176px line with the heading in a 14rem rail,
  // where text-xs wrapped the heading onto two lines.
  const badge = (
    <span
      data-testid="env-badge"
      className={`flex items-center gap-1.5 whitespace-nowrap font-mono text-[11px] font-medium ${snapshot ? "text-amber-400" : TEXT[mode]}`}
    >
      <span
        className={`h-1.5 w-1.5 flex-shrink-0 rounded-full ${snapshot ? "bg-amber-400" : DOT[mode]}`}
      />
      {snapshot ? SNAPSHOT_LABEL : MODE_LABEL[mode]}
    </span>
  );

  // Locked — read-only badge with the reason ON SCREEN, not `sr-only` plus a
  // `title`, which reaches neither a glancing mouse user nor anyone who never
  // hovers. The `title` stays as the hover affordance.
  if (!switchable) {
    return (
      <div
        className="rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2"
        title={lockReason}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="whitespace-nowrap text-xs text-zinc-400">
            {MODE_CONTROL_LABEL}
          </span>
          {badge}
        </div>
        {lockReason && (
          <p
            data-testid="env-lock-reason"
            className="mt-1.5 text-[11px] leading-snug text-zinc-400"
          >
            {lockReason}
          </p>
        )}
      </div>
    );
  }

  // One click, no confirm gate — the toast carries the Undo. Three lines
  // because one row could not hold the meaning: what the control decides,
  // which answer is current, and what a click DOES.
  const action = willSync
    ? `Switch to the ${MODE_LABEL.sandbox} & run the first sync`
    : `Switch to the ${MODE_LABEL[target]}`;

  return (
    <div>
      <Button
        variant="ghost"
        size="none"
        data-testid="env-toggle"
        onClick={() => switchTo(target, { undoable: true })}
        disabled={isPending}
        title={action}
        className="group w-full flex-col items-stretch gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2 text-left hover:border-zinc-600 disabled:opacity-60"
      >
        <span className="flex items-center justify-between gap-2">
          <span className="whitespace-nowrap text-xs text-zinc-400">
            {MODE_CONTROL_LABEL}
          </span>
          {badge}
        </span>
        <span className="flex items-center gap-1.5 text-[11px] leading-snug text-zinc-400 transition-colors group-hover:text-zinc-300">
          <span aria-hidden className="flex-shrink-0">
            ⇄
          </span>
          {syncing
            ? "First sync…"
            : isPending
              ? `Switching to the ${MODE_LABEL[target]}…`
              : action}
        </span>
      </Button>
      {error && <p className="mt-1.5 text-[11px] text-red-400">{error}</p>}
    </div>
  );
}
