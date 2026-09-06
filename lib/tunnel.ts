/**
 * Cloudflare Quick Tunnel manager, with automatic recovery.
 *
 * Uses the `cloudflared` npm package (binary installed on demand via
 * `npm run tunnel:install`). State is stored in globalThis so it survives
 * Next.js hot reloads without spawning duplicate processes.
 *
 * Recovery model: cloudflared itself heals transient network drops (the
 * process stays up, same URL). What it can't survive is the PROCESS dying —
 * crash, kill, machine sleep. When that happens mid-session, Studio respawns
 * it with exponential backoff and, because a respawned Quick Tunnel gets a
 * brand-new URL, re-registers the PayPal webhook for the new URL. The state
 * exposes `reconnecting`/`reconnectAttempt` so the UI can show recovery in
 * progress. After MAX_RECONNECT_ATTEMPTS consecutive failures Studio gives
 * up loudly (error state) rather than retrying forever.
 *
 * Concurrency: every user-initiated start/stop bumps a generation counter,
 * and every async continuation (spawn resolution, backoff timer, exit
 * events, re-registration) checks its captured generation before touching
 * state — so a stale process death or a slow respawn can never clobber a
 * newer session.
 *
 * No Cloudflare account needed — Quick Tunnels are ephemeral and free.
 */

import { Tunnel, bin } from "cloudflared";
import { existsSync } from "node:fs";
import type { TunnelState } from "@/types";
import {
  registerTunnelWebhook,
  unregisterTunnelWebhook,
  type RegisteredTunnelWebhook,
} from "@/lib/tunnel-webhook";
import { DEFAULT_PORT } from "@/lib/env";

/** Backoff schedule: 1s, 2s, 4s, 8s, 16s, then 30s — ~2 minutes total. */
const MAX_RECONNECT_ATTEMPTS = 8;
const BASE_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const SPAWN_TIMEOUT_MS = 30_000;

/**
 * What cloudflared publishes: Studio itself, on the one port lib/env.ts
 * defines. 127.0.0.1 (not localhost) keeps it off IPv6 resolution.
 */
const TUNNEL_TARGET = `http://127.0.0.1:${DEFAULT_PORT}`;

interface TunnelGlobal {
  instance: Tunnel | null;
  state: TunnelState;
  /**
   * The profile whose PayPal app holds `state.webhookId`, so a delivery can
   * be filed against the account it belongs to rather than whichever profile
   * is active when it arrives (app/api/webhooks/paypal/route.ts).
   *
   * Only ever read through `getRegisteredTunnelWebhook`, which requires
   * `state.webhookId` — the two are written together by
   * `setTunnelWebhookId`, so a value left here by a previous registration is
   * unreachable once the state has been reset.
   */
  webhookProfileId: string | null;
  /** Bumped on every user start/stop; stale async continuations bail out. */
  generation: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
}

declare global {
  var __studioTunnel: TunnelGlobal | undefined;
}

function emptyState(): TunnelState {
  return {
    active: false,
    url: null,
    webhookId: null,
    error: null,
    webhookError: null,
    reconnecting: false,
    reconnectAttempt: 0,
  };
}

function getGlobal(): TunnelGlobal {
  if (!globalThis.__studioTunnel) {
    globalThis.__studioTunnel = {
      instance: null,
      state: emptyState(),
      webhookProfileId: null,
      generation: 0,
      reconnectTimer: null,
    };
  }
  return globalThis.__studioTunnel;
}

/**
 * The webhook endpoint the receive route verifies tunnel deliveries
 * against — normally the one Studio registered when the tunnel came up —
 * together with the profile it was registered under.
 *
 * STUDIO_TUNNEL_WEBHOOK_ID seeds it for tests, which otherwise cannot reach
 * the registered-tunnel path at all (registration needs a real tunnel and a
 * real PayPal app). Fenced like the API-base seam: environment variable only,
 * and it only ever names an endpoint id — signatures are still checked
 * against whatever the PayPal API base answers.
 */
export function getRegisteredTunnelWebhook(): RegisteredTunnelWebhook | null {
  const g = getGlobal();
  if (g.state.webhookId) {
    return { id: g.state.webhookId, profileId: g.webhookProfileId };
  }
  const seeded = process.env.STUDIO_TUNNEL_WEBHOOK_ID?.trim();
  return seeded ? { id: seeded, profileId: null } : null;
}

/** Returns a snapshot of the current tunnel state. */
export function getTunnelState(): TunnelState {
  return { ...getGlobal().state };
}

/**
 * Store the PayPal webhook ID so it can be deleted on stop, with the profile
 * whose app it was registered under so deliveries can be routed to that
 * profile's database file.
 */
export function setTunnelWebhookId(
  webhookId: string,
  profileId: string | null,
): void {
  const g = getGlobal();
  g.state.webhookId = webhookId;
  g.state.webhookError = null;
  g.webhookProfileId = profileId;
}

/**
 * Hand the tunnel's PayPal registration over to a different app, in the two
 * halves a credential switch needs — `releaseTunnelWebhook` before the new
 * profile becomes active, `claimTunnelWebhook` after.
 *
 * The order is the whole point. A webhook endpoint lives inside ONE PayPal
 * app and only that app's token can delete it, so the teardown has to run
 * while the OLD profile is still the one Studio authenticates as. Skipping it
 * leaves PayPal delivering to an endpoint registered under credentials the
 * developer has moved on from — an endpoint that then counts against that
 * app's ten-webhook cap with nothing left able to remove it.
 *
 * Returns the live tunnel URL, so the caller knows there is a tunnel to
 * re-register at all, or null when no tunnel is up.
 */
export async function releaseTunnelWebhook(): Promise<string | null> {
  const g = getGlobal();
  const { webhookId, url, active } = g.state;
  if (webhookId) {
    try {
      await unregisterTunnelWebhook(webhookId);
    } catch {
      // Best effort, exactly like a stop: the id stays in the owned list, so
      // the next registration's sweep retries the delete.
    }
    g.state.webhookId = null;
    g.webhookProfileId = null;
  }
  return active ? url : null;
}

/**
 * Register the live tunnel URL under whatever profile is active NOW, and
 * report the failure in the UI rather than leaving the developer waiting for
 * events that can no longer arrive. Pair of `releaseTunnelWebhook` above.
 */
export async function claimTunnelWebhook(url: string): Promise<void> {
  try {
    const registered = await registerTunnelWebhook(url);
    if (registered) setTunnelWebhookId(registered.id, registered.profileId);
  } catch (err) {
    setTunnelWebhookError(
      err instanceof Error
        ? `PayPal webhook registration failed: ${err.message}`
        : "PayPal webhook registration failed",
    );
  }
}

/**
 * Records why PayPal webhook registration failed (e.g. the 10-webhooks-per-app
 * limit). The tunnel itself may still be up — this must be surfaced in the UI
 * or the developer waits for events that will never arrive.
 */
export function setTunnelWebhookError(message: string): void {
  getGlobal().state.webhookError = message;
}

function cancelReconnect(g: TunnelGlobal): void {
  if (g.reconnectTimer !== null) {
    clearTimeout(g.reconnectTimer);
    g.reconnectTimer = null;
  }
}

/**
 * Spawn one cloudflared process. Returns the process handle synchronously
 * (so stale continuations can stop THEIR process — never whatever
 * g.instance points to by then, which may belong to a newer session) plus a
 * promise for its public URL.
 *
 * The exit listener stays attached for the process's whole life: an exit
 * BEFORE the URL arrived rejects this attempt (a failed spawn — the caller
 * decides whether to retry), while an exit AFTER a successful spawn is an
 * unexpected death and flows into the recovery path.
 */
function spawnTunnel(
  g: TunnelGlobal,
  generation: number,
): { tunnel: Tunnel; url: Promise<string> } {
  const t = Tunnel.quick(TUNNEL_TARGET);
  g.instance = t;

  const url = new Promise<string>((resolve, reject) => {
    let settled = false;
    let sawUrl = false;

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      t.stop();
      reject(
        new Error(`Tunnel startup timed out (${SPAWN_TIMEOUT_MS / 1000}s)`),
      );
    }, SPAWN_TIMEOUT_MS);

    t.once("url", (u: string) => {
      if (settled) return;
      settled = true;
      sawUrl = true;
      clearTimeout(timeout);
      resolve(u);
    });

    t.once("error", (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(err);
    });

    t.on("exit", () => {
      clearTimeout(timeout);
      if (!settled) {
        // Died before ever producing a URL — this spawn attempt failed.
        settled = true;
        reject(new Error("cloudflared exited during startup"));
        return;
      }
      if (sawUrl) handleUnexpectedExit(g, generation);
    });
  });

  return { tunnel: t, url };
}

/**
 * A previously-healthy tunnel process died. Kick off (or continue) the
 * recovery loop — unless this exit belongs to a superseded session or a
 * clean stop already reset the state.
 */
function handleUnexpectedExit(g: TunnelGlobal, generation: number): void {
  if (generation !== g.generation) return; // old session's corpse — ignore
  g.instance = null;
  if (!g.state.active && !g.state.reconnecting) return; // clean stop
  scheduleReconnect(g, generation);
}

function scheduleReconnect(g: TunnelGlobal, generation: number): void {
  if (g.reconnectTimer !== null) return; // one pending attempt at a time

  const attempt = g.state.reconnectAttempt + 1;
  if (attempt > MAX_RECONNECT_ATTEMPTS) {
    g.state = {
      ...emptyState(),
      error:
        `Tunnel process died and could not be re-established after ` +
        `${MAX_RECONNECT_ATTEMPTS} attempts. Click Enable tunnel to try again.`,
    };
    return;
  }

  g.state = {
    ...emptyState(),
    reconnecting: true,
    reconnectAttempt: attempt,
  };

  const delay = Math.min(
    BASE_RECONNECT_DELAY_MS * 2 ** (attempt - 1),
    MAX_RECONNECT_DELAY_MS,
  );
  g.reconnectTimer = setTimeout(() => {
    g.reconnectTimer = null;
    void attemptReconnect(g, generation);
  }, delay);
}

async function attemptReconnect(
  g: TunnelGlobal,
  generation: number,
): Promise<void> {
  if (generation !== g.generation) return;

  const spawn = spawnTunnel(g, generation);
  let url: string;
  try {
    url = await spawn.url;
  } catch {
    if (generation !== g.generation) return;
    if (g.instance === spawn.tunnel) g.instance = null;
    scheduleReconnect(g, generation); // next attempt, longer delay
    return;
  }

  if (generation !== g.generation) {
    // User stopped/restarted while this spawn was in flight — this process
    // belongs to a dead session; kill it rather than leak it.
    spawn.tunnel.stop();
    return;
  }

  g.state = { ...emptyState(), active: true, url };

  // A respawned Quick Tunnel has a NEW URL — the old PayPal registration
  // points at a dead hostname, so re-register (the helper sweeps Studio's
  // own stale endpoint). Registration failure doesn't kill the tunnel; it
  // surfaces through webhookError exactly like on a manual start.
  try {
    const registered = await registerTunnelWebhook(url);
    if (generation !== g.generation) return;
    if (registered) setTunnelWebhookId(registered.id, registered.profileId);
  } catch (err) {
    if (generation !== g.generation) return;
    setTunnelWebhookError(
      err instanceof Error
        ? `PayPal webhook re-registration failed: ${err.message}`
        : "PayPal webhook re-registration failed",
    );
  }
}

/**
 * Start a Cloudflare Quick Tunnel and resolve with the public URL once ready.
 * The cloudflared binary is an opt-in download (`npm run tunnel:install`) —
 * explain that instead of surfacing a cryptic spawn ENOENT.
 */
export async function startCloudflared(): Promise<string> {
  const g = getGlobal();

  // Already running — return the existing URL immediately
  if (g.state.active && g.state.url) return g.state.url;

  if (!existsSync(bin)) {
    const message =
      "cloudflared binary not installed — the download is opt-in. Run " +
      "`npm run tunnel:install` in the studio directory (downloads the " +
      "pinned cloudflared release from GitHub), then start the tunnel again.";
    g.state = { ...emptyState(), error: message };
    throw new Error(message);
  }

  // A fresh user start supersedes any in-flight recovery.
  cancelReconnect(g);
  const generation = ++g.generation;
  g.state = emptyState();

  const spawn = spawnTunnel(g, generation);
  try {
    const url = await spawn.url;
    if (generation !== g.generation) {
      spawn.tunnel.stop();
      throw new Error("Tunnel start superseded by a newer start/stop");
    }
    g.state = { ...emptyState(), active: true, url };
    return url;
  } catch (err) {
    if (generation === g.generation) {
      if (g.instance === spawn.tunnel) g.instance = null;
      g.state = {
        ...emptyState(),
        error: err instanceof Error ? err.message : String(err),
      };
    }
    throw err;
  }
}

/** Stop the tunnel (and abandon any pending auto-recovery) cleanly. */
export function stopCloudflared(): void {
  const g = getGlobal();
  g.generation++; // invalidate every in-flight continuation
  cancelReconnect(g);
  g.instance?.stop();
  g.instance = null;
  g.state = emptyState();
}
