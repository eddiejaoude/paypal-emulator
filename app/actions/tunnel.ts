"use server";

/**
 * Server Actions for Cloudflare Quick Tunnel lifecycle management.
 *
 * startTunnel  — spawns cloudflared, waits for URL, registers with PayPal
 * stopTunnel   — kills process, deletes PayPal webhook
 * getTunnelStatus — returns current state (used on mount to restore UI)
 */

import { getApiBase, hasCredentials } from "@/lib/env";
import { getPayPalToken } from "@/lib/paypal-api";
import type { TunnelState } from "@/types";
import {
  startCloudflared,
  stopCloudflared,
  getTunnelState,
  setTunnelWebhookId,
} from "@/lib/tunnel";

const WEBHOOK_PATH = "/api/webhooks/paypal";

export async function getTunnelStatus(): Promise<TunnelState> {
  return getTunnelState();
}

export async function startTunnel(): Promise<TunnelState> {
  try {
    const url = await startCloudflared();

    // Register a catch-all webhook with PayPal so events flow into the tunnel
    if (hasCredentials()) {
      try {
        const token = await getPayPalToken();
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
        }
      } catch {
        // PayPal registration failed — tunnel still works, user can register manually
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
