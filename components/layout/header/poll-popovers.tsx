"use client";

/**
 * Poll mode's two popovers: what it is doing while it runs, and why it could
 * not start. Presentational — the toggle owns the poller state and the
 * actions these fire.
 */

import { SandboxStatusLink } from "@/components/dashboard/error-explanation-card";
import { CheckPayPalStatusButton } from "@/components/dashboard/check-paypal-status";
import { Button } from "@/components/ui/button";
import { IconX } from "@/components/ui/icons";
import { fmtTimeWithSeconds } from "@/lib/format";
import type { PollerState } from "@/lib/poller";

/** Poll mode is running: interval, this session's counts, and how to stop. */
export function PollingDetails({
  polling,
  syncError,
  syncStatusLink,
  isPending,
  onClose,
  onStop,
}: {
  polling: PollerState;
  syncError: string | null;
  /** The auto-sync failed on PayPal's side: link its sandbox status page. */
  syncStatusLink: boolean;
  isPending: boolean;
  onClose: () => void;
  onStop: () => void;
}) {
  return (
    <div className="overlay-enter absolute right-0 top-full z-50 mt-2 w-80 rounded-lg border border-orange-800/50 bg-zinc-900 p-4 shadow-xl">
      <div className="flex items-start justify-between">
        <p className="text-xs font-semibold text-orange-400">
          Polling PayPal for webhooks
        </p>
        <Button
          variant="ghost"
          size="none"
          onClick={onClose}
          aria-label="Close polling details"
        >
          <IconX />
        </Button>
      </div>

      <div className="mt-3 space-y-2.5">
        <div>
          <p className="text-xs text-zinc-400">Checks every</p>
          <p className="mt-0.5 font-mono text-xs text-zinc-300">
            {Math.round(polling.intervalMs / 1000)}s
            {polling.lastPollAt
              ? ` · last poll ${fmtTimeWithSeconds(polling.lastPollAt)}`
              : ""}
          </p>
        </div>
        <div>
          <p className="text-xs text-zinc-400">This session</p>
          <p className="mt-0.5 font-mono text-xs text-zinc-300">
            {polling.eventsSeen} new event
            {polling.eventsSeen === 1 ? "" : "s"} · {polling.eventsForwarded}{" "}
            forwarded
          </p>
        </div>
        {polling.lastError && (
          <p className="text-xs text-amber-400 break-words">
            Last poll failed: {polling.lastError}.{" "}
            {polling.backoffMs > 0
              ? `Backing off after ${polling.consecutiveFailures} consecutive ` +
                `failure${polling.consecutiveFailures === 1 ? "" : "s"}; ` +
                `next attempt in ${Math.round(polling.backoffMs / 1000)}s.`
              : "Retrying on the next tick."}
          </p>
        )}
        {syncError && (
          <div>
            <p className="text-xs text-amber-400 break-words">
              Auto-sync failed: {syncError}. The dashboard may be showing stale
              data. Use the Sync button to retry.
              {syncStatusLink && (
                <>
                  {" "}
                  <SandboxStatusLink />
                </>
              )}
            </p>
            {syncStatusLink && <CheckPayPalStatusButton />}
          </div>
        )}
      </div>

      <div className="mt-3 rounded border border-zinc-800 bg-zinc-950 px-3 py-2">
        <p className="text-xs text-zinc-400">
          PayPal never delivered these events, so forwards are{" "}
          <strong className="text-zinc-400">signed by PayPal Emulator</strong>{" "}
          instead: a handler that verifies through PayPal Emulator&apos;s API
          base (the <code className="font-mono text-zinc-400">/api/paypal</code>{" "}
          proxy or the emulator) gets SUCCESS (and FAILURE on tampering) exactly
          like a pushed delivery. Verifying against PayPal directly can&apos;t
          pass; forwards carry{" "}
          <code className="font-mono text-zinc-400">
            x-paypal-emulator-signature-verification: polled
          </code>{" "}
          so your handler can tell.
        </p>
      </div>

      <Button onClick={onStop} disabled={isPending} className="mt-3 w-full">
        Stop polling
      </Button>
    </div>
  );
}

/** Poll mode failed to start (offline / no credentials). Dismiss resets it. */
export function PollingUnavailable({
  polling,
  isPending,
  onClose,
  onDismiss,
}: {
  polling: PollerState;
  isPending: boolean;
  onClose: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="overlay-enter absolute right-0 top-full z-50 mt-2 w-80 rounded-lg border border-red-800/50 bg-zinc-900 p-4 shadow-xl">
      <div className="flex items-start justify-between">
        <p className="text-xs font-semibold text-red-400">
          Poll mode unavailable
        </p>
        <Button
          variant="ghost"
          size="none"
          onClick={onClose}
          aria-label="Close polling error details"
        >
          <IconX />
        </Button>
      </div>
      <p className="mt-2 text-xs text-zinc-400 break-words">
        {polling.lastError}
      </p>
      <Button
        variant="ghost"
        onClick={onDismiss}
        disabled={isPending}
        className="mt-3 w-full border border-zinc-800"
      >
        Dismiss
      </Button>
    </div>
  );
}
