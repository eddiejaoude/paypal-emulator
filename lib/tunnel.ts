/**
 * Cloudflare Quick Tunnel manager.
 *
 * Uses the `cloudflared` npm package which downloads the cloudflared binary
 * automatically during `npm install` — no manual system install required.
 *
 * State is stored in globalThis so it survives Next.js hot reloads without
 * spawning duplicate processes.
 *
 * No Cloudflare account needed — Quick Tunnels are ephemeral and free.
 */

import { Tunnel } from "cloudflared";
import type { TunnelState } from "@/types";

interface TunnelGlobal {
  instance: Tunnel | null;
  state: TunnelState;
}

declare global {
  var __studioTunnel: TunnelGlobal | undefined;
}

function getGlobal(): TunnelGlobal {
  if (!globalThis.__studioTunnel) {
    globalThis.__studioTunnel = {
      instance: null,
      state: { active: false, url: null, webhookId: null, error: null },
    };
  }
  return globalThis.__studioTunnel;
}

/** Returns a snapshot of the current tunnel state. */
export function getTunnelState(): TunnelState {
  return { ...getGlobal().state };
}

/** Stores the PayPal webhook ID so it can be deleted on stop. */
export function setTunnelWebhookId(webhookId: string): void {
  getGlobal().state.webhookId = webhookId;
}

/**
 * Start a Cloudflare Quick Tunnel and resolve with the public URL once ready.
 * The cloudflared binary is downloaded during `npm install` via the postinstall
 * script — it is guaranteed to exist by the time this runs.
 */
export function startCloudflared(): Promise<string> {
  const g = getGlobal();

  // Already running — return the existing URL immediately
  if (g.state.active && g.state.url) {
    return Promise.resolve(g.state.url);
  }

  return new Promise((resolve, reject) => {
    const t = Tunnel.quick("http://localhost:2999");
    g.instance = t;

    const timeout = setTimeout(() => {
      t.stop();
      g.state.error = "Tunnel startup timed out (30s)";
      reject(new Error(g.state.error));
    }, 30_000);

    t.once("url", (url: string) => {
      clearTimeout(timeout);
      g.state.url = url;
      g.state.active = true;
      g.state.error = null;
      resolve(url);
    });

    t.once("error", (err: Error) => {
      clearTimeout(timeout);
      g.instance = null;
      g.state = {
        active: false,
        url: null,
        webhookId: null,
        error: err.message,
      };
      reject(err);
    });

    t.on("exit", () => {
      clearTimeout(timeout);
      // Only reset if still marked active (unexpected exit, not a clean stop)
      if (g.state.active) {
        g.state = {
          active: false,
          url: null,
          webhookId: null,
          error: "Tunnel process exited unexpectedly",
        };
      }
      g.instance = null;
    });
  });
}

/** Stop the tunnel and reset state. */
export function stopCloudflared(): void {
  const g = getGlobal();
  g.instance?.stop();
  g.instance = null;
  g.state = { active: false, url: null, webhookId: null, error: null };
}
