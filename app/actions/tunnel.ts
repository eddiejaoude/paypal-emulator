"use server";

/**
 * Server Actions for Cloudflare Quick Tunnel lifecycle management.
 *
 * startTunnel  — spawns cloudflared, waits for URL, registers with PayPal
 * stopTunnel   — kills process, deletes PayPal webhook
 * getTunnelStatus — returns current state (used on mount to restore UI)
 */

import { getApiBase, hasCredentials } from "@/lib/env";
import {
  getPayPalToken,
  fetchPayPalWebhookEndpoints,
  deletePayPalWebhookEndpoint,
} from "@/lib/paypal-api";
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
 * leftovers eventually make every new registration fail. Sweep them before
 * registering, sparing whatever the current tunnel URL is.
 */
async function deleteStaleTunnelWebhooks(
  token: string,
  currentUrl: string,
): Promise<void> {
  const endpoints = await fetchPayPalWebhookEndpoints(token);
  for (const ep of endpoints) {
    if (!ep.url.includes(".trycloudflare.com")) continue;
    if (ep.url.startsWith(currentUrl)) continue;
    await deletePayPalWebhookEndpoint(token, ep.id).catch(() => undefined);
  }
}

export async function startTunnel(): Promise<TunnelState> {
  try {
    const url = await startCloudflared();

    // Register a catch-all webhook with PayPal so events flow into the tunnel.
    // Skip when this session already registered one (e.g. start clicked twice).
    if (hasCredentials() && !getTunnelState().webhookId) {
      try {
        const token = await getPayPalToken();

        await deleteStaleTunnelWebhooks(token, url).catch(() => undefined);

        const res = await fetch(
          `${await getApiBase()}/v1/notifications/webhooks`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              url: `${url}${WEBHOOK_PATH}`,
              event_types: [{ name: "*" }],
            }),
          },
        );
        if (res.ok) {
          const data = (await res.json()) as { id: string };
          setTunnelWebhookId(data.id);
        } else {
          // Surface the failure — silently swallowing it leaves the developer
          // waiting for events that will never arrive.
          const text = await res.text().catch(() => "");
          setTunnelWebhookError(
            `PayPal webhook registration failed (${res.status}): ${text || res.statusText}`,
          );
        }
      } catch (err) {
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
      await fetch(
        `${await getApiBase()}/v1/notifications/webhooks/${state.webhookId}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
        },
      );
    } catch {
      // Don't block stop if PayPal API is unreachable
    }
  }

  stopCloudflared();
  return getTunnelState();
}
