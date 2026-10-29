"use client";

import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useTransition,
} from "react";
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
  const [isSyncing, startSyncTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  /**
   * Set by a forward switch to a never-synced sandbox once the switch has
   * landed, and read when the layout it revalidated commits: the first sync
   * starts from there, outside the switch's transition (see the effect).
   */
  const firstSyncDue = useRef(false);

  const target: PayPalEmulatorMode = mode === "offline" ? "sandbox" : "offline";
  const willSync = mode === "offline" && targetNeverSynced;

  /**
   * The flip itself, and nothing after it. Returns false when the switch was
   * refused, having set the inline error.
   *
   * The first sync is NOT run here (#962). Next resolves the action before
   * it commits the layout the action revalidated, and that commit is a
   * transition update made while this async transition is pending, so React
   * entangles the two and holds the layout until this function settles.
   * Awaiting the sync here kept the badge on the emulator for the whole
   * first sync.
   */
  async function flip(to: PayPalEmulatorMode): Promise<boolean> {
    if (to === "sandbox") {
      const res = await switchToSandbox();
      if (!res.success) {
        setError(res.error ?? "Switch failed");
        return false;
      }
    } else {
      await loadMockData();
    }
    // Nudge the sync chip + activity feed to re-fetch. The mode flip commits
    // with this transition, once this function returns.
    window.dispatchEvent(new Event("paypal:synced"));
    return true;
  }

  /**
   * The confirmation carries the reversal instead of a confirm gate: a gate
   * would tax every deliberate switch to guard the accidental one, and the
   * view changes completely, so the only way back is the control that caused
   * it.
   *
   * `undoable` is false for the Undo itself: one step back, no ping-pong and
   * no second sync.
   */
  function confirmSwitch(to: PayPalEmulatorMode, undoable: boolean) {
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
  }

  function switchTo(
    to: PayPalEmulatorMode,
    { undoable }: { undoable: boolean },
  ) {
    setError(null);
    // Only the forward switch to a never-synced sandbox syncs. Undo passes
    // false: reversing a switch must never fetch anything the developer
    // didn't ask for, and on the way back to the emulator there is nothing
    // to fetch at all.
    const firstSync = undoable && to === "sandbox" && targetNeverSynced;
    startTransition(async () => {
      try {
        if (!(await flip(to))) return;
        if (firstSync) {
          // The toast waits for the sync (runFirstSync), so its Undo can
          // never race a sync still writing the sandbox's first batch.
          firstSyncDue.current = true;
          return;
        }
        confirmSwitch(to, undoable);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Switch failed");
      }
    });
  }

  /**
   * The first sync after a forward switch to a never-synced sandbox, so one
   * click lands on data instead of empty dashboards. PayPal Emulator's call,
   * not one the developer asked for: they asked for a mode, so Sync History
   * records it as automatic.
   *
   * Its own transition, started once the switch is on screen, so the sync
   * holds nothing but its own result and the "First sync…" line. An effect
   * event, because the effect below starts it and must not re-run when the
   * toast API or the toggle's other props change.
   */
  const runFirstSync = useEffectEvent(() => {
    startSyncTransition(async () => {
      try {
        const sync = await syncAll("auto");
        if (!sync.success) {
          setError(
            `Switched to the ${MODE_LABEL.sandbox}, but the first sync ` +
              `failed: ${sync.error ?? "unknown error"}. Retry with ` +
              `${SYNC_SANDBOX_ACTION} in the header's sync menu.`,
          );
        } else if (sync.failures && sync.failures.length > 0) {
          // The first sync attempts every type independently, so it can
          // leave the switch working and one dashboard empty. Reported as its
          // own sentence: the switch itself succeeded, which the failure
          // copy above would deny.
          setError(
            `Switched to the ${MODE_LABEL.sandbox} and synced. ` +
              describeSyncPartial(sync.failures),
          );
        }
      } catch (err) {
        setError(
          `Switched to the ${MODE_LABEL.sandbox}, but the first sync ` +
            `failed: ${err instanceof Error ? err.message : "unknown error"}. ` +
            `Retry with ${SYNC_SANDBOX_ACTION} in the header's sync menu.`,
        );
      }
      window.dispatchEvent(new Event("paypal:synced"));
      // The switch itself landed whatever the sync did, so it is confirmed,
      // with its Undo, either way.
      confirmSwitch("sandbox", true);
    });
  });

  // The first sync starts when the switch's layout has COMMITTED: this
  // effect runs after the render that brought `mode` to "sandbox". Starting
  // it any earlier, even from a transition of its own, would put the sync's
  // router update in the same batch as the switch's and hold the layout
  // again (#962).
  useEffect(() => {
    if (mode !== "sandbox" || !firstSyncDue.current) return;
    firstSyncDue.current = false;
    runFirstSync();
  }, [mode]);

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
        disabled={isPending || isSyncing}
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
          {isSyncing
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
