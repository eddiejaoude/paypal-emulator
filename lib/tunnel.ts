/**
 * Cloudflare Quick Tunnel manager, with automatic recovery.
 *
 * Uses the `cloudflared` npm package (binary installed on demand via
 * `npm run tunnel:install`). State is stored in globalThis so it survives
 * Next.js hot reloads without spawning duplicate processes.
 *
 * Recovery model: cloudflared itself heals transient network drops (the
 * process stays up, same URL). What it can't survive is the PROCESS dying —
 * crash, kill, machine sleep. When that happens mid-session, PayPal Emulator respawns
 * it with exponential backoff and, because a respawned Quick Tunnel gets a
 * brand-new URL, re-registers the PayPal webhook for the new URL. The state
 * exposes `reconnecting`/`reconnectAttempt` so the UI can show recovery in
 * progress. After MAX_RECONNECT_ATTEMPTS consecutive failures PayPal Emulator gives
 * up loudly (error state) rather than retrying forever.
 *
 * Concurrency: every user-initiated start/stop bumps a generation counter,
 * and every async continuation (spawn resolution, backoff timer, exit
 * events, re-registration) checks its captured generation before touching
 * state — so a stale process death or a slow respawn can never clobber a
 * newer session.
 *
 * A profile change, or going back online, moves the registration too, with
 * one entry point: `withTunnelWebhookHandover`. The endpoint lives inside one
 * PayPal app, so the delete has to go out under the credentials that created
 * it — which is why the two halves are private and the wrapper is not.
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
import { activeProfileIdSync } from "@/lib/state-store";
import { getPayPalEmulatorPort } from "@/lib/env";

/** Backoff schedule: 1s, 2s, 4s, 8s, 16s, then 30s — ~2 minutes total. */
const MAX_RECONNECT_ATTEMPTS = 8;
const BASE_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const SPAWN_TIMEOUT_MS = 30_000;

/**
 * What cloudflared publishes, and what the header's "Forwarding to" line
 * names: PayPal Emulator itself, on the port it is bound to (lib/env.ts
 * `getPayPalEmulatorPort`). One function for both, so the line names what
 * `spawnTunnel` actually dials instead of a copy that can drift (#1020).
 *
 * Evaluated per call, never captured at module load (check:docs `env-lazy`,
 * #286): the constant this replaced was built from a hard-coded 2999, so a
 * PayPal Emulator started on another port published a port nothing answered (#1037).
 * 127.0.0.1 (not localhost) keeps it off IPv6 resolution.
 */
export function getTunnelTarget(): string {
  return `http://127.0.0.1:${getPayPalEmulatorPort()}`;
}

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
  var __paypalEmulatorTunnel: TunnelGlobal | undefined;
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
  if (!globalThis.__paypalEmulatorTunnel) {
    globalThis.__paypalEmulatorTunnel = {
      instance: null,
      state: emptyState(),
      webhookProfileId: null,
      generation: 0,
      reconnectTimer: null,
    };
  }
  return globalThis.__paypalEmulatorTunnel;
}

/**
 * The webhook endpoint the receive route verifies tunnel deliveries
 * against — normally the one PayPal Emulator registered when the tunnel came up —
 * together with the profile it was registered under.
 *
 * PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID seeds it for tests, which otherwise cannot reach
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
  const seeded = process.env.PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID?.trim();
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
 * A change to WHICH profile PayPal Emulator authenticates as: activating one, or
 * removing one. Both can leave the tunnel's PayPal registration behind, and
 * the two need different questions asked of the current owner — see
 * `withTunnelWebhookHandover`.
 */
export type ProfileActivation = { activating: string } | { removing: string };

/**
 * Run a profile change with the tunnel's PayPal registration moved to match
 * it: released before the change, re-registered under the new profile once
 * it is active.
 *
 * The order protects the owner's credentials and the routing, not the token.
 * The delete goes out as the profile that registered the endpoint, whichever
 * one is active (`unregisterTunnelWebhook`), but a `removing` change takes
 * that profile's credentials with it: released after `apply()`, the owner
 * would no longer be a stored profile, so the entry would be dropped without
 * a request and PayPal Emulator would forget an endpoint still live in that app. And a
 * release that fails or never goes out has to leave the pre-change id and
 * routing in place, so the claim below can see the endpoint is still there
 * and register no second one beside it.
 *
 * Not handing over at all is worse. A registration left behind belongs to
 * the old app, which keeps delivering to it — and those deliveries are filed
 * against the profile that owns the endpoint (app/api/webhooks/paypal), so
 * the developer would sit in front of a switched PayPal Emulator watching events land
 * in the file they just switched away from. Worse, verification would then
 * check the OWNER's `webhook_id` with the ACTIVE profile's token, which
 * PayPal can only refuse, so every one of those deliveries is recorded
 * unverified and never forwarded.
 *
 * This wrapper exists because the pair was open-coded at the call sites, and
 * one of the three forgot it: `saveCredentialProfile` activates the app it
 * just stored, and it moved the token cache but not the registration. Every
 * activation path goes through here, so a fourth one cannot make the same
 * mistake by omission. Going back online (`goOnline`, app/actions/sync.ts)
 * is one: it activates the active profile's app, and a tunnel that came up
 * offline holds no registration until it does (#818).
 *
 * Doing NOTHING is a real answer. The pair costs a delete, a create and a
 * ~1-2s window in which PayPal delivers to an endpoint PayPal Emulator has already
 * forgotten, so it runs only when the registration is actually affected:
 * activating a profile that already owns it changes nothing, and deleting a
 * profile that neither owns it nor is active changes nothing either. With no
 * registration at all the claim still runs — that is the retry for a
 * registration that failed earlier.
 */
export async function withTunnelWebhookHandover<T>(
  change: ProfileActivation,
  apply: () => Promise<T>,
): Promise<T> {
  const before: TunnelWebhookRelease = handoverNeeded(change)
    ? await releaseTunnelWebhook()
    : { url: null, outcome: "kept" };
  try {
    return await apply();
  } finally {
    // A delete that never went out is tried once more now the change has
    // run: an activation that itself brings PayPal Emulator online (saving a profile
    // with `activateAsDataSource`) released while still offline, and
    // without this it left the old app's endpoint registered, nothing in
    // the new app and no error to say so. Still offline, it keeps them again
    // and sends nothing. A delete that FAILED is not retried: PayPal already
    // answered, and its `webhookError` tells the developer what to do.
    //
    // Activations only. A removal cannot bring PayPal Emulator online, and after
    // `apply()` its owner is no longer a stored profile, so a retry would
    // drop the entry without a request (the release-before-removal reason
    // above) and forget an endpoint still live in that app.
    const released =
      before.url && before.outcome === "kept" && "activating" in change
        ? await releaseTunnelWebhook()
        : before;
    // Claimed in a finally, so a refused switch or a failing data delete puts
    // the registration back instead of leaving the tunnel registered nowhere:
    // the profile would be gone, the endpoint deleted, and nothing left to
    // re-register it until the developer restarted the tunnel by hand.
    //
    // Not claimed when the delete FAILED or never went out (offline),
    // though. That endpoint is still live in the other app and still
    // delivering here, so PayPal Emulator keeps its id and its routing
    // (releaseTunnelWebhook) and those deliveries stay verifiable and
    // correctly filed. Registering a second endpoint for the same URL on top
    // of it would add a leak against the new app's ten-webhook cap and make
    // the deliveries of one of the two unverifiable whichever id PayPal Emulator kept
    // — there is one slot, not two.
    if (released.url && released.outcome === "released") {
      await claimTunnelWebhook(released.url);
    }
  }
}

/**
 * Whether `change` leaves the current registration in the wrong app.
 *
 * Every caller has already established that the change is REAL: an
 * `activating` id that names no stored profile never reaches
 * `withTunnelWebhookHandover` at all, because `switchCredentialProfile`
 * refuses it before the activation machinery runs (app/actions/credentials).
 * Going back online (`goOnline`, app/actions/sync.ts) passes no id of the
 * caller's: it activates `activeProfileIdSync()`, which only ever names a
 * stored profile. A `removing` id that names nothing is neither the owner
 * nor the active profile, so both of the tests below already answer no.
 */
function handoverNeeded(change: ProfileActivation): boolean {
  const g = getGlobal();
  // Nothing registered: the claim is a retry, not a handover, so let it run.
  if (!g.state.webhookId) return true;
  const owner = g.webhookProfileId;
  if ("activating" in change) return owner !== change.activating;
  return owner === change.removing || change.removing === activeProfileIdSync();
}

/**
 * What `releaseTunnelWebhook` did with the registration: deleted it (or there
 * was none), kept it because no delete went out, or kept it because PayPal
 * refused the delete. The handover retries the second and never the third.
 */
type TunnelWebhookRelease = {
  url: string | null;
  outcome: "released" | "kept" | "failed";
};

/**
 * Delete the tunnel's PayPal registration and report what happened, plus
 * the live tunnel URL so the caller knows there is a tunnel to re-register at
 * all (null when none is up). The first half of
 * `withTunnelWebhookHandover`, which is the only thing that should call it.
 *
 * A FAILED delete keeps the id and its profile routing, and says so in
 * `webhookError`. The endpoint is still live at PayPal whatever this function
 * managed to do, so forgetting it made PayPal Emulator blind twice over: its
 * deliveries were verified against whatever replaced it and filed against
 * whatever was active, and the record that it is PayPal Emulator's to remove was gone
 * from tunnel state. A delete that never went out (offline, where only the
 * emulator answers) keeps them the same way, with no error because nothing
 * failed: the handover asks again once the change has run, which releases it
 * as its owner when that change brought PayPal Emulator online.
 *
 * The owned-list entry survives too. `unregisterTunnelWebhook` drops it only
 * when PayPal confirms the delete, or when the owner is no longer a stored
 * profile and nothing in PayPal Emulator could ever confirm one. And
 * `registerTunnelWebhook` ADOPTS an owned endpoint that still points at the
 * current tunnel URL rather than trying to create a second one for it — which
 * PayPal refuses as a duplicate. That is what makes the retry real rather
 * than a comment: switching back to the app that holds it re-adopts it, an
 * online stop deletes it with the owner's token from whichever profile is
 * active, and a later start sweeps it.
 */
async function releaseTunnelWebhook(): Promise<TunnelWebhookRelease> {
  const g = getGlobal();
  const { webhookId, url, active } = g.state;
  let outcome: TunnelWebhookRelease["outcome"] = "released";
  if (webhookId) {
    try {
      if (await unregisterTunnelWebhook(webhookId)) {
        g.state.webhookId = null;
        g.webhookProfileId = null;
      } else {
        outcome = "kept";
      }
    } catch (err) {
      outcome = "failed";
      setTunnelWebhookError(
        `PayPal webhook ${webhookId} could not be removed from the ` +
          `previous sandbox app${refusalReason(err)}. It is still live, so ` +
          "PayPal Emulator keeps routing its deliveries to that profile and did not " +
          "register a second endpoint for this tunnel. Stop and start the " +
          "tunnel to try the handover again.",
      );
    }
  }
  return { url: active ? url : null, outcome };
}

/**
 * Register the live tunnel URL under whatever profile is active NOW, and
 * report the failure in the UI rather than leaving the developer waiting for
 * events that can no longer arrive. Second half of the handover above, and
 * called only from it.
 */
async function claimTunnelWebhook(url: string): Promise<void> {
  try {
    const registered = await registerTunnelWebhook(url);
    if (registered) setTunnelWebhookId(registered.id, registered.profileId);
  } catch (err) {
    setTunnelWebhookError(webhookRegistrationFailure(err));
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

/**
 * Why a refusal happened, as the clause a tunnel-state sentence appends, or
 * nothing at all when the throw carried no words of its own. Three call sites
 * share it, and the alternative each of them had was `String(err)`: a
 * non-Error value rendered as "[object Object]" in front of a reader, which
 * is an internal in copy and tells them nothing (#431).
 */
function refusalReason(cause: unknown): string {
  return cause instanceof Error && cause.message !== ""
    ? `: ${cause.message}`
    : "";
}

/**
 * Why this tunnel has no PayPal webhook, as every surface that reads
 * `webhookError` prints it: the tunnel popover, the command palette
 * (lib/command-actions.ts) and the MCP tunnel tools (`tunnelOrThrow`,
 * lib/mcp/validate.ts).
 *
 * ONE sentence, and a COMPLETE one. Three call sites built the fragment
 * "PayPal webhook registration failed" (twice here, once in
 * app/actions/tunnel.ts) and then two readers each appended their own tail
 * about events not arriving, so the half that mattered was written three
 * times and the next step nowhere (#431). The next step belongs here because
 * the state is the same whichever call site reached it: the tunnel is up, no
 * webhook is registered, and nothing will be delivered until one is.
 */
export function webhookRegistrationFailure(cause: unknown): string {
  return (
    `PayPal would not register this tunnel's webhook${refusalReason(cause)}. ` +
    "No events will reach PayPal Emulator until one is registered: stop and start " +
    "the tunnel to try again, and delete an unused endpoint on the Webhooks " +
    "page first if PayPal named the endpoint limit."
  );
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
  const t = Tunnel.quick(getTunnelTarget());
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
  // points at a dead hostname, so re-register (the helper sweeps PayPal Emulator's
  // own stale endpoint). Registration failure doesn't kill the tunnel; it
  // surfaces through webhookError exactly like on a manual start.
  try {
    const registered = await registerTunnelWebhook(url);
    if (generation !== g.generation) return;
    if (registered) setTunnelWebhookId(registered.id, registered.profileId);
  } catch (err) {
    if (generation !== g.generation) return;
    setTunnelWebhookError(webhookRegistrationFailure(err));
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
      "cloudflared binary not installed: the download is opt-in. Run " +
      "`npm run tunnel:install` in the paypal-emulator directory (downloads the " +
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
