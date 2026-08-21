"use server";

/**
 * Server Actions for Cloudflare Quick Tunnel lifecycle management.
 *
 * startTunnel  — spawns cloudflared, waits for URL, registers with PayPal
 * stopTunnel   — kills process, deletes PayPal webhook
 * getTunnelStatus — returns current state (used on mount to restore UI)
 */

import { hasCredentials, isOffline } from "@/lib/env";
import {
  getPayPalToken,
  fetchPayPalWebhookEndpoints,
  createPayPalWebhookEndpoint,
  deletePayPalWebhookEndpoint,
} from "@/lib/paypal-api";
import {
  getOwnedTunnelWebhookIds,
  addOwnedTunnelWebhookId,
  removeOwnedTunnelWebhookId,
} from "@/lib/sync-store";
import type { TunnelState } from "@/types";
import {
  startCloudflared,
  stopCloudflared,
  getTunnelState,
  setTunnelWebhookId,
  setTunnelWebhookError,
} from "@/lib/tunnel";

const WEBHOOK_PATH = "/api/webhooks/paypal";

export async function getTunnelStatus(): Promise<TunnelState> {
  return getTunnelState();
}

/**
 * Quick Tunnel URLs are ephemeral, so endpoints registered in previous
 * sessions are dead weight — and PayPal caps webhooks at 10 per app, so
 * leftovers eventually make every new registration fail.
 *
 * Only endpoints Studio itself registered (tracked by id in the local DB)
 * are swept. A *.trycloudflare.com URL is NOT proof of ownership — a
 * teammate's Studio or any other tunnel-based tool may have registered it
 * against the same PayPal app, and deleting it would break them silently.
 * Unknown endpoints are left alone; the Webhooks page lists them for an
 * explicit, human-confirmed delete.
 */
async function deleteStaleTunnelWebhooks(
  token: string,
  currentUrl: string,
): Promise<void> {
  const owned = await getOwnedTunnelWebhookIds();
  if (owned.length === 0) return;

  const endpoints = await fetchPayPalWebhookEndpoints(token);
  for (const ep of endpoints) {
    if (!owned.includes(ep.id)) continue;
    if (ep.url.startsWith(currentUrl)) continue;
    await deletePayPalWebhookEndpoint(token, ep.id)
      .then(() => removeOwnedTunnelWebhookId(ep.id))
      .catch(() => undefined);
  }

  // Owned ids that PayPal no longer knows about are stale bookkeeping.
  const knownIds = new Set(endpoints.map((ep) => ep.id));
  for (const id of owned) {
    if (!knownIds.has(id)) await removeOwnedTunnelWebhookId(id);
  }
}

export async function startTunnel(): Promise<TunnelState> {
  try {
    const url = await startCloudflared();

    // Register a catch-all webhook with PayPal so events flow into the tunnel.
    // Skipped offline: there is no PayPal to register with, and registering
    // the public URL against the local emulator would be meaningless. Also
    // skip when this session already registered one (start clicked twice).
    if (
      hasCredentials() &&
      !(await isOffline()) &&
      !getTunnelState().webhookId
    ) {
      try {
        const token = await getPayPalToken();

        await deleteStaleTunnelWebhooks(token, url).catch(() => undefined);

        const endpoint = await createPayPalWebhookEndpoint(
          token,
          `${url}${WEBHOOK_PATH}`,
          ["*"],
        );
        await addOwnedTunnelWebhookId(endpoint.id);
        setTunnelWebhookId(endpoint.id);
      } catch (err) {
        // Surface the failure — silently swallowing it leaves the developer
        // waiting for events that will never arrive.
        setTunnelWebhookError(
          err instanceof Error
            ? `PayPal webhook registration failed: ${err.message}`
            : "PayPal webhook registration failed",
        );
      }
    }
  } catch {
    // startCloudflared already wrote the error to tunnel state
  }

  return getTunnelState();
}

export async function stopTunnel(): Promise<TunnelState> {
  const state = getTunnelState();

  // Best-effort: delete the PayPal webhook before killing the process
  if (state.webhookId && hasCredentials()) {
    try {
      const token = await getPayPalToken();
      await deletePayPalWebhookEndpoint(token, state.webhookId);
      await removeOwnedTunnelWebhookId(state.webhookId);
    } catch {
      // Don't block stop if PayPal API is unreachable — the id stays in the
      // owned list, so the next startTunnel() sweep retries the delete.
    }
  }

  stopCloudflared();
  return getTunnelState();
}
