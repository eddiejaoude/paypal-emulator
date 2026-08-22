"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { syncAll, loadMockData } from "@/app/actions/sync";

type Mode = "offline" | "sandbox" | "live";

interface Props {
  mode: Mode;
  /** True when the UI may flip Offline ⇄ Sandbox (creds set, not env-forced). */
  switchable: boolean;
  /** Why the toggle is locked, shown as a tooltip when not switchable. */
  lockReason?: string;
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
 * Offline ⇄ Sandbox in one place (reusing the sync actions underneath), with a
 * short confirm because each direction reshapes the dashboard's data. When it
 * isn't (no credentials, or PAYPAL_ENVIRONMENT pins the mode), it stays a
 * read-only badge with a tooltip explaining why.
 */
export function EnvToggle({ mode, switchable, lockReason }: Props) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const target: Mode = mode === "offline" ? "sandbox" : "offline";

  function doSwitch() {
    setError(null);
    startTransition(async () => {
      try {
        if (mode === "offline") {
          const res = await syncAll();
          if (!res.success) {
            setError(res.error ?? "Sync failed");
            return;
          }
        } else {
          await loadMockData();
        }
        setConfirming(false);
        router.refresh();
        // Nudge the sync chip + activity feed to re-fetch.
        window.dispatchEvent(new Event("paypal:synced"));
      } catch (err) {
        setError(err instanceof Error ? err.message : "Switch failed");
      }
    });
  }

  const badge = (
    <span
      className={`flex items-center gap-1.5 font-mono text-xs font-medium ${TEXT[mode]}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${DOT[mode]}`} />
      {LABEL[mode]}
    </span>
  );

  // Locked — read-only badge with an explanation.
  if (!switchable) {
    return (
      <div
        className="flex items-center justify-between rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2"
        title={lockReason}
      >
        <span className="text-xs text-zinc-500">Environment</span>
        {badge}
      </div>
    );
  }

  // Confirm step — each direction reshapes the data.
  if (confirming) {
    return (
      <div className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2.5">
        <p className="text-[11px] leading-relaxed text-zinc-400">
          {mode === "offline"
            ? "Switch to Sandbox? Pulls your real sandbox data and replaces the sample data."
            : "Switch to Offline? Loads sample data and starts the local emulator."}
        </p>
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            onClick={() => setConfirming(false)}
            disabled={isPending}
            className="flex-1 rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] text-zinc-300 transition-colors hover:bg-zinc-700 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={doSwitch}
            disabled={isPending}
            className="flex-1 rounded border border-blue-700 bg-blue-800/50 px-2 py-1 text-[11px] font-medium text-blue-200 transition-colors hover:bg-blue-700/50 disabled:cursor-wait disabled:opacity-60"
          >
            {isPending ? "Switching…" : `Switch to ${LABEL[target]}`}
          </button>
        </div>
        {error && <p className="mt-1.5 text-[11px] text-red-400">{error}</p>}
      </div>
    );
  }

  // Idle — the badge is a button.
  return (
    <button
      type="button"
      onClick={() => setConfirming(true)}
      title={`Switch to ${LABEL[target]}`}
      className="group flex w-full items-center justify-between rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2 transition-colors hover:border-zinc-600"
    >
      <span className="text-xs text-zinc-500">Environment</span>
      <span className="flex items-center gap-2">
        {badge}
        <span
          aria-hidden
          className="text-[11px] text-zinc-600 transition-colors group-hover:text-zinc-300"
        >
          ⇄
        </span>
      </span>
    </button>
  );
}
