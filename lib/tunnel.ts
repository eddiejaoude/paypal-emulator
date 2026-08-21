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

import { Tunnel, bin } from "cloudflared";
import { existsSync } from "node:fs";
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
      state: {
        active: false,
        url: null,
        webhookId: null,
        error: null,
        webhookError: null,
      },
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
  getGlobal().state.webhookError = null;
}

/**
 * Records why PayPal webhook registration failed (e.g. the 10-webhooks-per-app
 * limit). The tunnel itself may still be up — this must be surfaced in the UI
 * or the developer waits for events that will never arrive.
 */
export function setTunnelWebhookError(message: string): void {
  getGlobal().state.webhookError = message;
}

/**
 * Start a Cloudflare Quick Tunnel and resolve with the public URL once ready.
 * The cloudflared binary is normally downloaded during `npm install`, but that
 * download can fail (proxy, firewall, offline install) without failing the
 * install — so check here and explain how to retry instead of surfacing a
 * cryptic spawn ENOENT.
 */
export function startCloudflared(): Promise<string> {
  const g = getGlobal();

  // Already running — return the existing URL immediately
  if (g.state.active && g.state.url) {
    return Promise.resolve(g.state.url);
  }

  if (!existsSync(bin)) {
    const message =
      "cloudflared binary not installed — the download is opt-in. Run " +
      "`npm run tunnel:install` in the studio directory (downloads the " +
      "pinned cloudflared release from GitHub), then start the tunnel again.";
    g.state.error = message;
    return Promise.reject(new Error(message));
  }

  return new Promise((resolve, reject) => {
    // 127.0.0.1, not localhost: the server binds IPv4 loopback only (see the
    // dev/start scripts), and localhost can resolve to ::1 first.
    const t = Tunnel.quick("http://127.0.0.1:2999");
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
        webhookError: null,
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
          webhookError: null,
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
  g.state = {
    active: false,
    url: null,
    webhookId: null,
    error: null,
    webhookError: null,
  };
}
