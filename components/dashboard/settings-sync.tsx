"use client";

import { useEffect, useState, useTransition } from "react";
import { updateSyncDays, loadMockData } from "@/app/actions/sync";
import { Button } from "@/components/ui/button";
import { useTimeout } from "@/lib/use-timeout";
import { MODE_CONTROL_LABEL, MODE_LABEL } from "@/lib/mode-copy";
import { InlineError } from "@/components/ui/inline-error";

interface Props {
  currentDays: number;
  hasSyncedData: boolean;
}

export function SyncSettingsForm({ currentDays, hasSyncedData }: Props) {
  const [days, setDays] = useState(currentDays);
  const [saved, setSaved] = useState(false);
  const [mockState, setMockState] = useState<
    "idle" | "confirming" | "loading" | "done"
  >("idle");
  const [mockError, setMockError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  // Its own transition, so the restore does not disable the window's Save.
  const [, startRestore] = useTransition();
  // Two independent confirmations, so two timers: a sample-data load must not
  // strand "Saved ✓" on screen, or the other way round.
  const scheduleSavedReset = useTimeout();
  const scheduleMockReset = useTimeout();

  // The stored window is the source of truth. A reset (or a save made in
  // another tab) revalidates this page with a new `currentDays`, and the input
  // has to follow it — reconciled during render, React's way of resetting
  // state from a changed prop, rather than a setState-in-effect cascade.
  // A value the user has typed but not saved does not move: the prop is
  // unchanged until the server's number actually does. `saved` is left alone
  // — the save itself revalidates this page, so clearing the acknowledgement
  // here would erase "Saved ✓" the instant it appeared.
  const [seenDays, setSeenDays] = useState(currentDays);
  if (currentDays !== seenDays) {
    setSeenDays(currentDays);
    setDays(currentDays);
  }

  function handleDaysChange(e: React.ChangeEvent<HTMLInputElement>) {
    setDays(Number(e.target.value));
    setSaved(false);
  }

  function handleSaveDays() {
    // Clamp to the server's 1–31 rule BEFORE saving and reflect the clamped
    // value in the input — otherwise typing 45 showed "Saved ✓" while the
    // server silently stored 31 and the UI kept displaying 45.
    const clamped = Math.max(1, Math.min(31, Math.round(days) || 7));
    startTransition(async () => {
      await updateSyncDays(clamped);
      setDays(clamped);
      setSaved(true);
      scheduleSavedReset(() => setSaved(false), 3000);
    });
  }

  /**
   * The confirmation commits WITH the layout the action re-rendered, never
   * before it (#934). Next resolves an awaited Server Action as soon as its
   * result arrives, and commits the revalidated tree the same response
   * carries afterwards, as a transition (server-action-reducer.js calls
   * `resolve(actionResult)` before it builds the router state). Awaited
   * bare, "Sample data restored." painted while the sidebar still read
   * "PayPal sandbox" and its toggle still offered the emulator, so a click
   * in that window switched to the emulator a second time instead of back
   * to the sandbox. The busier the machine, the wider that window.
   *
   * Inside one async transition, React holds every transition update until
   * the action settles and commits them together. An update after an
   * `await` is only part of that when it is wrapped in `startTransition`
   * again (react.dev/reference/react/useTransition, "React doesn't treat my
   * state update after await as a Transition"), which is why "done" is. Its
   * reset timer starts from the commit, below, so a slow commit cannot spend
   * the three seconds before the confirmation has painted.
   */
  function handleLoadMock() {
    setMockState("loading");
    setMockError(null);
    startRestore(async () => {
      try {
        await loadMockData();
      } catch (err) {
        // Without this, a failure left the button stuck on "Clearing…"
        // forever with no indication anything went wrong.
        setMockError(err instanceof Error ? err.message : "Loading failed");
        setMockState("idle");
        return;
      }
      window.dispatchEvent(new Event("paypal:synced"));
      startRestore(() => setMockState("done"));
    });
  }

  useEffect(() => {
    if (mockState === "done") {
      scheduleMockReset(() => setMockState("idle"), 3000);
    }
  }, [mockState, scheduleMockReset]);

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900 divide-y divide-zinc-800">
      {/* Sync window */}
      <div className="px-4 py-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            {/* A real <label htmlFor>, the same shape settings-chaos.tsx's
                Knob uses, so the visible text IS the accessible name and the
                two cannot drift. It was a bare <p> beside the input, which
                axe rates a critical `label` violation — nothing caught it
                because /dashboard/settings had never been audited: the a11y
                spec derived its routes from `nav a`, and this page hangs off
                the sidebar footer, outside that nav. That list now comes from
                the filesystem, so this input is audited on every run. */}
            <label
              htmlFor="sync-window-days"
              className="text-xs font-medium text-zinc-300"
            >
              Sync window
            </label>
            <p className="mt-0.5 text-xs text-zinc-400">
              How many days back to fetch transactions on sync. Plans and
              webhook endpoints are always fetched in full regardless of this
              setting.
            </p>
          </div>
          <div className="flex flex-shrink-0 items-center gap-2">
            <input
              id="sync-window-days"
              type="number"
              min={1}
              max={31}
              value={days}
              onChange={handleDaysChange}
              className="w-16 rounded border border-zinc-700 bg-zinc-800 px-2 py-1.5 text-center font-mono text-xs text-zinc-200 focus:border-zinc-500 focus:outline-none"
            />
            <span className="text-xs text-zinc-400">days</span>
            <Button
              onClick={handleSaveDays}
              disabled={isPending || days === currentDays}
              className="disabled:cursor-not-allowed disabled:opacity-40"
            >
              {saved ? "Saved ✓" : "Save"}
            </Button>
          </div>
        </div>
        <p className="mt-2 text-[10px] text-zinc-400">
          Maximum 31 days: PayPal&apos;s Transaction Search API rejects longer
          date ranges. Note: transaction data can lag up to ~3 hours behind real
          time.
        </p>
      </div>

      {/* Load sample data */}
      <div className="px-4 py-4">
        {/* A polite live region that is on the page BEFORE the confirmation
            fills it, so the result is announced and not only painted: a
            region mounted together with its text is not reliably read out.
            Empty, it takes no space. The confirm strip and the button stay
            outside it, so pressing them announces nothing. */}
        <div role="status">
          {mockState === "done" && (
            <div className="flex items-center gap-2 rounded-md border border-green-900/40 bg-green-950/20 px-3 py-2.5">
              <svg
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden
              >
                <circle
                  cx="8"
                  cy="8"
                  r="7"
                  stroke="#4ade80"
                  strokeWidth="1.5"
                />
                <path
                  d="M5 8l2 2 4-4"
                  stroke="#4ade80"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <p className="text-xs text-green-400">Sample data restored.</p>
            </div>
          )}
        </div>
        {mockState === "done" ? null : mockState === "confirming" ? (
          <div className="rounded-md border border-amber-900/40 bg-amber-950/20 px-3 py-3">
            {/* Nothing is cleared. `loadMockData()` points the data source at
                `offline.db` and seeds it only if it is empty (app/actions/
                sync.ts) — the sandbox app's own `sandbox.<id>.db` is not
                opened, let alone written. This box used to promise "this will
                clear all synced PayPal data", which is the one thing a
                developer would rightly refuse to click, and a promise PayPal Emulator
                does not keep either way. */}
            <p className="text-xs text-amber-300">
              This points PayPal Emulator at the{" "}
              {MODE_LABEL.offline.toLowerCase()} and shows its sample data.
              Nothing is deleted: your synced sandbox data stays in that
              app&apos;s own database and comes back when you switch the{" "}
              {MODE_CONTROL_LABEL} back.
            </p>
            <div className="mt-3 flex items-center gap-2">
              <Button onClick={() => setMockState("idle")}>Cancel</Button>
              <Button
                variant="warn"
                onClick={handleLoadMock}
                className="font-medium"
              >
                Yes, restore sample data
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-between">
            <div>
              <p className="text-xs font-medium text-zinc-300">
                Restore sample data
              </p>
              <p className="mt-0.5 text-xs text-zinc-400">
                {hasSyncedData
                  ? `Switch to the ${MODE_LABEL.offline.toLowerCase()} and show its sample data. Your synced data is kept.`
                  : "No synced data. The dashboard is already showing sample data."}
              </p>
            </div>
            <Button
              onClick={() => setMockState("confirming")}
              disabled={!hasSyncedData || mockState === "loading"}
              className="flex-shrink-0 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {mockState === "loading" ? "Clearing…" : "Load sample data"}
            </Button>
          </div>
        )}
        {mockError && (
          <InlineError>Loading sample data failed: {mockError}</InlineError>
        )}
      </div>
    </div>
  );
}
