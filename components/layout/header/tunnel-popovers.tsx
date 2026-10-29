"use client";

/**
 * The tunnel's three popovers: the details of a live one, the respawn PayPal Emulator
 * is running after the process died, and the error a failed start left
 * behind. Presentational — the toggle owns the tunnel state and the actions.
 */

import { SandboxStatusLink } from "@/components/dashboard/error-explanation-card";
import { CheckPayPalStatusButton } from "@/components/dashboard/check-paypal-status";
import { Button } from "@/components/ui/button";
import { IconX } from "@/components/ui/icons";
import { ADD_SANDBOX_HINT } from "@/lib/setup-credentials";

const WEBHOOK_PATH = "/api/webhooks/paypal";

/** A live tunnel: its public URL, what it forwards to, and its PayPal registration. */
export function TunnelDetails({
  url,
  target,
  webhookId,
  webhookError,
  syncError,
  syncStatusLink,
  isPending,
  onClose,
  onStop,
}: {
  url: string;
  /** The origin cloudflared dials (lib/tunnel.ts `getTunnelTarget`). */
  target: string;
  webhookId: string | null;
  webhookError: string | null;
  syncError: string | null;
  /** The auto-sync failed on PayPal's side: link its sandbox status page. */
  syncStatusLink: boolean;
  isPending: boolean;
  onClose: () => void;
  onStop: () => void;
}) {
  return (
    <div className="overlay-enter absolute right-0 top-full z-50 mt-2 w-80 rounded-lg border border-zinc-700 bg-zinc-900 p-4 shadow-xl">
      <div className="flex items-start justify-between">
        <p className="text-xs font-semibold text-zinc-300">
          Cloudflare tunnel active
        </p>
        <Button
          variant="ghost"
          size="none"
          onClick={onClose}
          aria-label="Close tunnel details"
        >
          <IconX />
        </Button>
      </div>

      <div className="mt-3 space-y-2.5">
        <div>
          <p className="text-xs text-zinc-400">Public URL</p>
          <p className="mt-0.5 font-mono text-xs text-green-400 break-all">
            {url}
          </p>
        </div>
        <div>
          <p className="text-xs text-zinc-400">Forwarding to</p>
          <p className="mt-0.5 font-mono text-xs text-zinc-300 break-all">
            {target}
            {WEBHOOK_PATH}
          </p>
        </div>
        <div>
          <p className="text-xs text-zinc-400">Registered with PayPal</p>
          {webhookId ? (
            <>
              <p className="mt-0.5 font-mono text-xs text-zinc-400 break-all">
                {url}
                {WEBHOOK_PATH}
              </p>
              <p className="mt-0.5 font-mono text-xs text-zinc-400">
                ID: {webhookId}
              </p>
            </>
          ) : webhookError ? (
            // Verbatim: the sentence lib/tunnel.ts writes already says what
            // it affected and what to do next, and this used to append its
            // own half of that (#431).
            <p role="alert" className="mt-0.5 text-xs text-red-400 break-words">
              {webhookError}
            </p>
          ) : (
            <p className="mt-0.5 text-xs text-zinc-400">
              Not registered. Add a sandbox {ADD_SANDBOX_HINT} to auto-register
              on start.
            </p>
          )}
        </div>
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
          Quick Tunnels generate a new URL each session. PayPal Emulator
          registers it with PayPal on start and removes it on stop.
        </p>
      </div>

      <Button
        variant="danger"
        onClick={onStop}
        disabled={isPending}
        className="mt-3 w-full bg-red-950/30 hover:bg-red-950/50"
      >
        Stop tunnel + remove webhook
      </Button>
    </div>
  );
}

/** The cloudflared process exited; PayPal Emulator is respawning it with backoff. */
export function TunnelReconnecting({
  reconnectAttempt,
  isPending,
  onClose,
  onStop,
}: {
  reconnectAttempt: number;
  isPending: boolean;
  onClose: () => void;
  onStop: () => void;
}) {
  return (
    <div className="overlay-enter absolute right-0 top-full z-50 mt-2 w-80 rounded-lg border border-amber-800/50 bg-zinc-900 p-4 shadow-xl">
      <div className="flex items-start justify-between">
        <p className="text-xs font-semibold text-amber-400">
          Tunnel reconnecting
        </p>
        <Button
          variant="ghost"
          size="none"
          onClick={onClose}
          aria-label="Close tunnel reconnect details"
        >
          <IconX />
        </Button>
      </div>
      <p className="mt-2 text-xs text-zinc-400">
        The cloudflared process exited unexpectedly. PayPal Emulator is
        respawning it (attempt {reconnectAttempt} of 8) and will re-register the
        webhook on the new URL automatically. Events PayPal sends while the
        tunnel is down will not reach PayPal Emulator.
      </p>
      <Button onClick={onStop} disabled={isPending} className="mt-3 w-full">
        Stop trying + stop tunnel
      </Button>
    </div>
  );
}

/** A failed start. Retry dismisses the error and starts again. */
export function TunnelError({
  error,
  isPending,
  onClose,
  onRetry,
  onDismiss,
}: {
  error: string;
  isPending: boolean;
  onClose: () => void;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="overlay-enter absolute right-0 top-full z-50 mt-2 w-72 rounded-lg border border-red-800/50 bg-zinc-900 p-4 shadow-xl">
      <div className="flex items-start justify-between">
        <p className="text-xs font-semibold text-red-400">Tunnel error</p>
        <Button
          variant="ghost"
          size="none"
          onClick={onClose}
          aria-label="Close tunnel error details"
        >
          <IconX />
        </Button>
      </div>
      <p className="mt-2 font-mono text-xs text-zinc-400 break-words">
        {error}
      </p>
      <div className="mt-3 flex gap-2">
        <Button onClick={onRetry} disabled={isPending} className="flex-1">
          Retry
        </Button>
        <Button
          variant="ghost"
          onClick={onDismiss}
          className="flex-1 border border-zinc-800"
        >
          Dismiss
        </Button>
      </div>
    </div>
  );
}
