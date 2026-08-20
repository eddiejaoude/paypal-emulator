"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { updateSyncDays, loadMockData } from "@/app/actions/sync";

interface Props {
  currentDays: number;
  hasSyncedData: boolean;
}

export function SyncSettingsForm({ currentDays, hasSyncedData }: Props) {
  const router = useRouter();
  const [days, setDays] = useState(currentDays);
  const [saved, setSaved] = useState(false);
  const [mockState, setMockState] = useState<
    "idle" | "confirming" | "loading" | "done"
  >("idle");
  const [mockError, setMockError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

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
      setTimeout(() => setSaved(false), 3000);
    });
  }

  async function handleLoadMock() {
    setMockState("loading");
    setMockError(null);
    try {
      await loadMockData();
      router.refresh();
      window.dispatchEvent(new Event("paypal:synced"));
      setMockState("done");
      setTimeout(() => setMockState("idle"), 3000);
    } catch (err) {
      // Without this, a failure left the button stuck on "Clearing…" forever
      // with no indication anything went wrong.
      setMockError(err instanceof Error ? err.message : "Loading failed");
      setMockState("idle");
    }
  }

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900 divide-y divide-zinc-800">
      {/* Sync window */}
      <div className="px-4 py-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-xs font-medium text-zinc-300">Sync window</p>
            <p className="mt-0.5 text-xs text-zinc-500">
              How many days back to fetch transactions on sync. Plans and
              webhook endpoints are always fetched in full regardless of this
              setting.
            </p>
          </div>
          <div className="flex flex-shrink-0 items-center gap-2">
            <input
              type="number"
              min={1}
              max={31}
              value={days}
              onChange={handleDaysChange}
              className="w-16 rounded border border-zinc-700 bg-zinc-800 px-2 py-1.5 text-center font-mono text-xs text-zinc-200 focus:border-zinc-500 focus:outline-none"
            />
            <span className="text-xs text-zinc-500">days</span>
            <button
              type="button"
              onClick={handleSaveDays}
              disabled={isPending || days === currentDays}
              className="rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 transition-colors hover:border-zinc-600 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {saved ? "Saved ✓" : "Save"}
            </button>
          </div>
        </div>
        <p className="mt-2 text-[10px] text-zinc-500">
          Maximum 31 days — PayPal&apos;s Transaction Search API rejects longer
          date ranges. Note: transaction data can lag up to ~3 hours behind real
          time.
        </p>
      </div>

      {/* Load mock data */}
      <div className="px-4 py-4">
        {mockState === "done" ? (
          <div className="flex items-center gap-2 rounded-md border border-green-900/40 bg-green-950/20 px-3 py-2.5">
            <svg
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              aria-hidden
            >
              <circle cx="8" cy="8" r="7" stroke="#4ade80" strokeWidth="1.5" />
              <path
                d="M5 8l2 2 4-4"
                stroke="#4ade80"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <p className="text-xs text-green-400">
              Mock data restored. Dashboard is showing sample data.
            </p>
          </div>
        ) : mockState === "confirming" ? (
          <div className="rounded-md border border-amber-900/40 bg-amber-950/20 px-3 py-3">
            <p className="text-xs text-amber-300">
              This will clear all synced PayPal data. Pages will return to
              showing mock/sample data until you sync again.
            </p>
            <div className="mt-3 flex items-center gap-2">
              <button
                type="button"
                onClick={() => setMockState("idle")}
                className="rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 transition-colors hover:bg-zinc-700"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleLoadMock}
                className="rounded border border-amber-800 bg-amber-950/40 px-3 py-1.5 text-xs font-medium text-amber-300 transition-colors hover:bg-amber-900/40"
              >
                Yes, restore mock data
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-between">
            <div>
              <p className="text-xs font-medium text-zinc-300">
                Restore mock data
              </p>
              <p className="mt-0.5 text-xs text-zinc-500">
                {hasSyncedData
                  ? "Clear synced data so the dashboard shows sample data again."
                  : "No synced data — dashboard already showing sample data."}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setMockState("confirming")}
              disabled={!hasSyncedData || mockState === "loading"}
              className="flex-shrink-0 rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-400 transition-colors hover:border-zinc-600 hover:text-zinc-200 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {mockState === "loading" ? "Clearing…" : "Load mock data"}
            </button>
          </div>
        )}
        {mockError && (
          <p className="mt-2 rounded border border-red-800 bg-red-950/50 px-3 py-1.5 text-xs text-red-400">
            Loading sample data failed: {mockError}
          </p>
        )}
      </div>
    </div>
  );
}
