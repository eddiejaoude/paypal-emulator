"use server";

/**
 * Server Actions for Cloudflare Quick Tunnel lifecycle management.
 *
 * startTunnel  — spawns cloudflared, waits for URL, registers with PayPal
 * stopTunnel   — kills process, deletes PayPal webhook
 * getTunnelStatus — returns current state (used on mount + polled by the
 *                   header chip while the tunnel is active/reconnecting, so
 *                   auto-recovery is visible without user interaction)
 * Registration lives in lib/tunnel-webhook.ts, shared with the auto-recovery
 * path in lib/tunnel.ts (a respawned Quick Tunnel gets a new URL and must
 * re-register itself).
 *
 * start/stop are gated with `assertLocalRequest`: the tunnel they control is
 * what exposes this machine, and the tunnel forwards the whole app, so these
 * two are reachable at the public URL the moment one is up. `getTunnelStatus`
 * is not gated — it only reads, and the header chip polls it.
 */

import {
  registerTunnelWebhook,
  unregisterTunnelWebhook,
} from "@/lib/tunnel-webhook";
import { assertLocalRequest, refuseInSnapshot } from "@/app/actions/result";
import { stopPolling } from "@/lib/poller";
import type { TunnelState } from "@/types";
import {
  startCloudflared,
  stopCloudflared,
  getTunnelState,
  setTunnelWebhookId,
  setTunnelWebhookError,
  webhookRegistrationFailure,
} from "@/lib/tunnel";

export async function getTunnelStatus(): Promise<TunnelState> {
  return getTunnelState();
}

export async function startTunnel(): Promise<TunnelState> {
  await assertLocalRequest("webhook tunnel");
  // A Quick Tunnel is a connection to Cloudflare and a webhook registered at
  // PayPal: both are network, and the snapshot makes none (#292).
  const frozen = refuseInSnapshot("Starting the webhook tunnel");
  if (frozen) return { ...getTunnelState(), error: frozen.error };

  // Mutual exclusion with poll mode: polling would re-fetch the same events
  // the tunnel pushes, keyed differently — one relay at a time.
  stopPolling();

  try {
    const url = await startCloudflared();

    // Register a catch-all webhook with PayPal so events flow into the tunnel.
    // Skip when this session already registered one (e.g. start clicked
    // twice); the helper itself skips offline/credential-less modes.
    if (!getTunnelState().webhookId) {
      try {
        const registered = await registerTunnelWebhook(url);
        if (registered) setTunnelWebhookId(registered.id, registered.profileId);
      } catch (err) {
        // Surface the failure: silently swallowing it leaves the developer
        // waiting for events that will never arrive. The sentence is
        // lib/tunnel.ts's, shared with the auto-recovery path, which reaches
        // the identical state from a respawned tunnel (#431).
        setTunnelWebhookError(webhookRegistrationFailure(err));
      }
    }
  } catch {
    // startCloudflared already wrote the error to tunnel state
  }

  return getTunnelState();
}

export async function stopTunnel(): Promise<TunnelState> {
  await assertLocalRequest("webhook tunnel");

  const state = getTunnelState();

  // Best-effort: delete the PayPal webhook before killing the process
  if (state.webhookId) {
    try {
      await unregisterTunnelWebhook(state.webhookId);
    } catch {
      // Don't block stop if PayPal API is unreachable — the id stays in the
      // owned list, so the next startTunnel() sweep retries the delete.
    }
  }

  stopCloudflared();
  return getTunnelState();
}
