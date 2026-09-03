"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { resetAllData } from "@/app/dashboard/settings/actions";

interface Props {
  eventCount: number;
  /** The environment whose database file the reset wipes. */
  mode: "offline" | "sandbox" | "live";
}

type State = "idle" | "confirming" | "loading" | "done";

export function ResetButton({ eventCount, mode }: Props) {
  const router = useRouter();
  const [state, setState] = useState<State>("idle");
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  // The confirm REPLACES the button that opened it, so focus would otherwise
  // fall to <body> — leaving a keyboard user tabbing from the top of the page
  // to reach a destructive prompt they were never told about. Land on the
  // safe choice, never on "Yes, delete".
  useEffect(() => {
    if (state === "confirming") cancelRef.current?.focus();
  }, [state]);

  async function handleConfirm() {
    setState("loading");
    setError(null);
    try {
      await resetAllData();
      router.refresh();
      setState("done");
      setTimeout(() => setState("idle"), 3000);
    } catch (err) {
      // A silent snap back to idle left the user unable to tell whether
      // their data was actually deleted — say what happened.
      setError(
        err instanceof Error
          ? err.message
          : "Reset failed — your data was not fully deleted.",
      );
      setState("idle");
    }
  }

  if (state === "done") {
    return (
      <div className="flex items-center gap-2 rounded-md border border-green-900/40 bg-green-950/20 px-4 py-3">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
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
          {mode.charAt(0).toUpperCase() + mode.slice(1)} data cleared.
        </p>
      </div>
    );
  }

  if (state === "confirming") {
    return (
      <div className="rounded-md border border-red-900/50 bg-red-950/20 px-4 py-3.5">
        {/* role=alert so the warning is spoken when it appears; without it
            the prompt is silent and only the buttons change. */}
        <div role="alert">
          <p className="text-xs font-medium text-red-300">
            This will permanently delete the{" "}
            <span className="font-semibold">
              {mode} environment&apos;s data
            </span>{" "}
            — synced PayPal records, subscribers,{" "}
            {eventCount > 0
              ? `${eventCount} received webhook event${eventCount !== 1 ? "s" : ""}`
              : "received webhook events"}
            , and sync history. It cannot be undone.
          </p>
          <p className="mt-1 text-xs text-red-300/70">
            Each environment has its own database file, so other environments
            and shared settings (sync window, mode) are untouched.
            {mode === "offline" &&
              " The sample dataset reloads automatically afterwards."}
          </p>
        </div>
        <div className="mt-3 flex items-center gap-2">
          <button
            ref={cancelRef}
            type="button"
            onClick={() => setState("idle")}
            className="rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 transition-colors hover:bg-zinc-700"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            className="rounded border border-red-800 bg-red-950 px-3 py-1.5 text-xs font-medium text-red-300 transition-colors hover:bg-red-900 hover:text-red-200"
          >
            Yes, delete {mode} data
          </button>
        </div>
      </div>
    );
  }

  return (
    <div>
      {error && (
        <p className="mb-3 rounded border border-red-800 bg-red-950/50 px-3 py-1.5 text-xs text-red-400">
          Reset failed: {error}
        </p>
      )}
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs font-medium text-zinc-300">Reset all data</p>
          <p className="mt-0.5 text-xs text-zinc-400">
            Deletes the {mode} environment&apos;s synced data, subscribers,{" "}
            {eventCount > 0
              ? `${eventCount} webhook event${eventCount !== 1 ? "s" : ""}`
              : "webhook events"}
            , and sync history. Other environments are kept.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setState("confirming")}
          disabled={state === "loading"}
          className="flex-shrink-0 rounded border border-red-900/50 bg-transparent px-3 py-1.5 text-xs text-red-500 transition-colors hover:border-red-800 hover:bg-red-950/30 hover:text-red-400 disabled:opacity-50"
        >
          {state === "loading" ? "Deleting…" : "Reset all data"}
        </button>
      </div>
    </div>
  );
}
