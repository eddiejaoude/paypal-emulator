"use client";

import { useState, useTransition } from "react";
import { switchToSandbox, loadMockData, syncAll } from "@/app/actions/sync";
import { useToast } from "@/components/ui/toast";
import { Button } from "@/components/ui/button";
import {
  MODE_CONTROL_LABEL,
  MODE_LABEL,
  SYNC_SANDBOX_ACTION,
  type StudioMode,
} from "@/lib/mode-copy";

interface Props {
  mode: StudioMode;
  /**
   * True when the UI may flip Local emulator ⇄ PayPal sandbox (a sandbox app
   * is stored, and STUDIO_OFFLINE does not pin the emulator).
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
}

const DOT: Record<StudioMode, string> = {
  offline: "bg-violet-400",
  sandbox: "bg-green-400",
};
const TEXT: Record<StudioMode, string> = {
  offline: "text-violet-400",
  sandbox: "text-green-400",
};

/**
 * The sidebar's API-target control: WHERE Studio sends PayPal requests.
 *
 * It is the mode switch, and the one thing it now says out loud is that it is
 * not the other control. The header chip picks WHICH sandbox app authenticates
 * a request; this picks whether a request is made to PayPal at all. Both used
 * to be called "sandbox" — the badge here read "Sandbox", the chip up there
 * reads "Marketplace", and "add a sandbox with + in the header" named the
 * chip — so the pair looked like two views of one setting, and choosing an
 * app in the header while the dashboard did not move looked like a broken
 * control rather than a saved preference. So the heading names the QUESTION
 * ("API target"), and the value names the thing that answers a call: the
 * **Local emulator** running inside Studio, or the **PayPal sandbox**.
 *
 * When the target is switchable it flips in one click. Switching is
 * non-destructive — each target keeps its own database file, so the sandbox
 * lands on its last-synced state immediately (offer a Sync to refresh) and
 * the emulator shows its sample data; neither wipes the other. The FIRST
 * switch to a never-synced sandbox also runs the first sync, so one click
 * lands on real data rather than empty dashboards — and a failed first sync
 * leaves the switch intact with an inline error. When the target is pinned
 * (no stored sandbox app, or STUDIO_OFFLINE forces it), it stays a read-only
 * badge and the reason is rendered as VISIBLE text: it names an environment
 * variable to remove and a restart, or a control to go and use, and a
 * tooltip is not where an instruction that answers "why can't I click this"
 * belongs.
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

  const target: StudioMode = mode === "offline" ? "sandbox" : "offline";
  const willSync = mode === "offline" && targetNeverSynced;

  /**
   * The flip itself. `firstSync` pulls sandbox's first batch so one click
   * lands on data instead of empty dashboards; Undo passes false — reversing
   * a switch must never fetch anything the developer didn't ask for, and on
   * the way back to the emulator there is nothing to fetch at all.
   *
   * Returns false when the switch was refused, having set the inline error.
   */
  async function flip(to: StudioMode, firstSync: boolean): Promise<boolean> {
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
            `Switched to the ${MODE_LABEL.sandbox}, but the first sync ` +
              `failed: ${sync.error ?? "unknown error"}. Retry with ` +
              `${SYNC_SANDBOX_ACTION} in the header's sync menu.`,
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
   * failed first sync) and the only reverse is the same control, which reads
   * as the thing that just caused it. So the confirmation carries the
   * reversal.
   *
   * `undoable` is false for the Undo itself: one step back, no ping-pong, and
   * no second sync.
   */
  function switchTo(to: StudioMode, { undoable }: { undoable: boolean }) {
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

  // The value, and only the value. `whitespace-nowrap` because both labels
  // are two words, and 11px rather than 12px because the pair has to share
  // one 176px line with the heading: measured in the 14rem rail, "API target"
  // is 58px and "Local emulator" was 113px at text-xs, which wrapped the
  // HEADING onto two lines. At text-[11px] the badge is ~104px and the row
  // fits with room to spare. Both mode labels are 14 characters, so neither
  // is the tight one.
  const badge = (
    <span
      data-testid="env-badge"
      className={`flex items-center gap-1.5 whitespace-nowrap font-mono text-[11px] font-medium ${TEXT[mode]}`}
    >
      <span className={`h-1.5 w-1.5 flex-shrink-0 rounded-full ${DOT[mode]}`} />
      {MODE_LABEL[mode]}
    </span>
  );

  // Locked — read-only badge with the reason ON SCREEN. It used to be a
  // `title` plus an `sr-only` copy, which is the one presentation that
  // reaches neither a mouse user glancing at a greyed control nor anyone who
  // never hovers it: the reason is an instruction ("remove STUDIO_OFFLINE=1
  // and restart", "add a sandbox with + in the header"), and an instruction
  // nobody can see is not an explanation. The `title` stays as the hover
  // affordance it always was.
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

  // Switching is non-destructive, so the control is a one-click toggle — no
  // confirm gate; the confirmation toast carries the Undo instead. An inline
  // error appears if the switch is rejected.
  //
  // Three lines rather than one row, because one row could not hold the
  // meaning: the heading says what the control decides, the badge says which
  // answer is current, and the last line says what a click DOES. Squeezing
  // the last two onto one line is what made "Environment · Sandbox ⇄" a
  // control whose effect had to be guessed (or hovered for).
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
