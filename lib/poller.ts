/**
 * Poll-mode webhook relay ("pull mode") — the tunnel alternative.
 *
 * Instead of exposing a public URL for PayPal to push to, PayPal Emulator polls
 * PayPal's webhook-events API and feeds anything new through the SAME
 * pipeline as tunnel deliveries: store in SQLite, forward to
 * PAYPAL_EMULATOR_FORWARD_URL, apply state transitions, notify the UI. No inbound
 * connectivity, no cloudflared — it works on locked-down networks.
 *
 * Dedup, in three layers (events must never be forwarded twice):
 *   1. Rows are keyed by PayPal's globally-unique EVENT id (WH-…) via
 *      addEventIfNew — re-fetching the same event across polls and across
 *      PayPal Emulator restarts is a durable, DB-enforced no-op.
 *   2. A watermark (persisted per PROFILE as `poll_cursor:sandbox:<id>`,
 *      advancing with the newest create_time of a FULLY consumed window)
 *      bounds each fetch, re-requesting a 60s overlap so clock skew can't
 *      drop events; the overlap is absorbed by layer 1.
 *   3. hasEventWithPayloadId() catches the tunnel↔poll transition window:
 *      tunnel deliveries key rows by TRANSMISSION id, so the primary key
 *      alone can't see that a pushed delivery and a polled fetch are the
 *      same logical event.
 *
 * The watermark survives restarts on purpose: a cursor that reset to "now"
 * would silently drop everything created while PayPal Emulator was down. It only
 * advances once the whole window has been paged in (webhooks-events
 * paginates by HATEOAS `next`, see fetchPayPalWebhookEventsRaw), because
 * advancing on a partial page would strand every event behind it.
 *
 * Failures back off exponentially from the configured interval up to
 * MAX_INTERVAL_MS, honouring a Retry-After when PayPal sent one, and reset
 * on the first success — a sustained 429 must not be re-requested every
 * tick, and the current backoff is part of the state the chip renders.
 *
 * Trust model: polled events carry verification "polled" — PayPal Emulator fetched
 * them from PayPal over authenticated TLS, so they're authentic by
 * provenance and safe to act on, but there was no delivery to
 * signature-check, so a forwarded copy can never pass the app's own
 * verify-webhook-signature call. The forward headers say so.
 *
 * Concurrency mirrors lib/tunnel.ts: a generation counter bumped on every
 * start/stop invalidates in-flight polls, and the next poll is scheduled
 * only after the previous one completes — polls never overlap. A profile
 * switch bumps it too (`reanchorPolling`): the tick in flight belongs to the
 * profile whose token it fetched, so it keeps writing to that profile's
 * database file and is not allowed to move the new profile's watermark.
 */

import "server-only";

import { getForwardUrl, isOffline } from "@/lib/env";
import { NO_SANDBOX_CREDENTIALS_MESSAGE } from "@/lib/credential-profiles";
import {
  activeProfileIdSync,
  hasStoredCredentials,
  resolveDbEnv,
  sandboxSnapshotActive,
} from "@/lib/state-store";
import { snapshotRefusal } from "@/lib/mode-copy";
import { withDbEnv } from "@/lib/db";
import { PayPalApiError } from "@/lib/paypal-http";
import { getConfig, setConfig } from "@/lib/sync-store";
import { getPayPalToken, fetchPayPalWebhookEventsRaw } from "@/lib/paypal-api";
import {
  addEventIfNew,
  addAttempt,
  hasEventWithPayloadId,
  setProcessed,
  type ReceivedEvent,
} from "@/lib/webhook-store";
import { decideForward, type ProcessRecord } from "@/lib/webhook-policy";
import { forwardToApp, buildForwardHeaders } from "@/lib/forward";
import { processWebhookEvent } from "@/lib/webhook-processing";
import {
  signWebhookDelivery,
  POLL_TRANSMISSION_PREFIX,
} from "@/lib/emulator/signature";
import { emitTransfer, eventBus, WEBHOOK_RECEIVED } from "@/lib/event-bus";
import { nowIso } from "@/lib/now";

export interface PollerState {
  active: boolean;
  intervalMs: number;
  /** ISO time of the last completed poll (successful or not). */
  lastPollAt: string | null;
  /** Why the last poll (or start attempt) failed; null when healthy. */
  lastError: string | null;
  /** New events stored this session. */
  eventsSeen: number;
  /** Of those, how many the app accepted (2xx on forward). */
  eventsForwarded: number;
  /** Consecutive failed polls; back to 0 on the first success. */
  consecutiveFailures: number;
  /**
   * Delay before the next attempt while backing off, in ms — 0 whenever the
   * last poll succeeded, so the chip can say "retrying in 20s" instead of
   * implying the configured interval still applies.
   */
  backoffMs: number;
}

const DEFAULT_INTERVAL_MS = 10_000;
const MIN_INTERVAL_MS = 2_000;
const MAX_INTERVAL_MS = 60_000;
/** Re-request this much history each poll — clock-skew safety; deduped away. */
const OVERLAP_MS = 60_000;
/**
 * Where the resumed cursor is clamped. PayPal keeps webhook events for a
 * limited window (its Events dashboard exposes ~30 days), so asking for
 * anything older buys nothing and can only be refused: a cursor from a
 * months-old session resumes 30 days back, not at its own stale timestamp.
 */
const MAX_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1_000;
/**
 * Config key holding the watermark, so it survives a restart — one key PER
 * PROFILE.
 *
 * The config store is shared across environments by design
 * (lib/state-store.ts), so a single key made the watermark shared too: after
 * a profile switch the relay resumed from the OTHER app's newest event and
 * silently skipped everything of the new app's that was older than it. The
 * `:sandbox` middle stays for the flat key an earlier PayPal Emulator wrote, which is
 * still read once as the fallback below — a session that resumed from "now"
 * instead would replay nothing and drop whatever arrived while PayPal Emulator was
 * down.
 */
function cursorKey(profileId: string | null): string {
  return profileId ? `poll_cursor:sandbox:${profileId}` : "poll_cursor:sandbox";
}

/** The pre-per-profile key, read when a profile has no cursor of its own. */
const LEGACY_CURSOR_KEY = "poll_cursor:sandbox";

interface PollerGlobal {
  state: PollerState;
  /** Bumped on every start/stop; stale async continuations bail out. */
  generation: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** Newest create_time seen (ms since epoch) — the fetch window's anchor. */
  newestSeenMs: number;
}

declare global {
  var __paypalEmulatorPoller: PollerGlobal | undefined;
}

function resolveIntervalMs(): number {
  const raw = Number(process.env.PAYPAL_EMULATOR_POLL_INTERVAL_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_INTERVAL_MS;
  return Math.min(Math.max(raw, MIN_INTERVAL_MS), MAX_INTERVAL_MS);
}

function idleState(): PollerState {
  return {
    active: false,
    intervalMs: resolveIntervalMs(),
    lastPollAt: null,
    lastError: null,
    eventsSeen: 0,
    eventsForwarded: 0,
    consecutiveFailures: 0,
    backoffMs: 0,
  };
}

function getGlobal(): PollerGlobal {
  if (!globalThis.__paypalEmulatorPoller) {
    globalThis.__paypalEmulatorPoller = {
      state: idleState(),
      generation: 0,
      timer: null,
      newestSeenMs: 0,
    };
  }
  return globalThis.__paypalEmulatorPoller;
}

/** Snapshot of the current poller state. */
export function getPollerState(): PollerState {
  return { ...getGlobal().state };
}

/**
 * The watermark to resume from: the persisted cursor, clamped into
 * [now − MAX_LOOKBACK_MS, now]. Both ends matter — an ancient cursor asks for
 * a window PayPal no longer serves, and one written by a skewed clock (or
 * corrupted to a huge number) would sit in the future and silently skip every
 * event PayPal reports. With nothing stored, relaying starts now.
 */
async function resumeCursorMs(key: string): Promise<number> {
  const now = Date.now();
  let stored = 0;
  try {
    const own = await getConfig(key, "");
    stored = Number(own || (await getConfig(LEGACY_CURSOR_KEY, "")));
  } catch {
    // An unreadable state file must not stop the relay from starting.
    return now;
  }
  if (!Number.isFinite(stored) || stored <= 0) return now;
  return Math.min(Math.max(stored, now - MAX_LOOKBACK_MS), now);
}

/**
 * Why polling may not run right now, or null when it may.
 *
 * Shared by `startPolling` and `reanchorPolling` because a profile change can
 * put PayPal Emulator into either refusal while the relay is already ticking: deleting
 * the last profile leaves nothing to authenticate as, and the mode that falls
 * out of that is offline. Re-anchoring without asking kept the loop running
 * against the emulator's own environment, writing polled events into
 * `offline.db` with no credentials behind them.
 */
async function pollingRefusal(): Promise<string | null> {
  // Polling asks PayPal for its own event history, so it needs a credential
  // pair. Since credentials live in profiles rather than the environment,
  // this is the same refusal every other sandbox-only operation gives — one
  // string, so the fix the developer reads is the same wherever they hit it.
  if (!hasStoredCredentials()) return NO_SANDBOX_CREDENTIALS_MESSAGE;
  // The sandbox snapshot (#292) asks PayPal nothing. Here as well as in the
  // Server Action because `reanchorPolling` answers to this list too.
  if (sandboxSnapshotActive())
    return snapshotRefusal("Polling for webhook events");
  if (await isOffline()) {
    return (
      "Polling is online-only. Offline, the emulator already delivers " +
      "events straight to your forward URL. There is nothing to poll."
    );
  }
  return null;
}

/**
 * Start polling.
 *
 * The relay resumes where the last session left off — the persisted
 * `poll_cursor` watermark — so events created while PayPal Emulator was down are
 * relayed rather than dropped. On a first run there is no cursor and
 * relaying begins now: older events are history, to be inspected via sync,
 * exactly like starting a tunnel.
 *
 * Refuses offline (emulator events already flow locally) and with no stored
 * sandbox profile; the refusal lands in lastError for the UI.
 */
export async function startPolling(): Promise<PollerState> {
  const g = getGlobal();
  if (g.state.active) return getPollerState();

  const refusal = await pollingRefusal();
  if (refusal) {
    g.state = { ...idleState(), lastError: refusal };
    return getPollerState();
  }

  const generation = ++g.generation;
  g.state = { ...idleState(), active: true };
  g.newestSeenMs = await resumeCursorMs(cursorKey(activeProfileIdSync()));

  void pollLoop(g, generation);
  return getPollerState();
}

/** Stop polling and reset. Also used to dismiss a failed-start error. */
export function stopPolling(): void {
  const g = getGlobal();
  g.generation++;
  if (g.timer !== null) {
    clearTimeout(g.timer);
    g.timer = null;
  }
  g.state = idleState();
}

/**
 * Re-anchor the relay on the newly active profile, and leave it alone when it
 * is not running.
 *
 * Called by every activation path (`activateProfile` in
 * app/actions/credentials.ts). Two things are per profile and neither
 * followed a switch on its own: the watermark, which is why B's events older
 * than A's newest were silently skipped, and the token the loop fetches. The
 * generation bump is what makes the in-flight tick harmless — it fetched with
 * the OLD profile's token and pinned its writes to that profile's database
 * (see pollOnce), so it may finish those writes, but it must not move the new
 * profile's watermark or schedule the next tick.
 *
 * A profile change can also make polling impossible, and this restart has to
 * honour exactly the refusals a fresh `startPolling` would: deleting the LAST
 * profile left the relay ticking with no credentials and the mode resolved to
 * offline, so it fetched nothing and filed the emulator's own environment as
 * if it were a sandbox. The refusal stops the loop and lands in lastError,
 * which is the same thing the developer would have been told by the button.
 */
export async function reanchorPolling(): Promise<void> {
  const g = getGlobal();
  if (!g.state.active) return;
  // Bumped before the awaits below, whichever way this ends: the in-flight
  // tick belongs to the profile that is no longer active, and it must not
  // schedule another one or move the watermark.
  const generation = ++g.generation;
  if (g.timer !== null) {
    clearTimeout(g.timer);
    g.timer = null;
  }
  const refusal = await pollingRefusal();
  if (refusal) {
    g.state = { ...idleState(), lastError: refusal };
    return;
  }
  g.newestSeenMs = await resumeCursorMs(cursorKey(activeProfileIdSync()));
  void pollLoop(g, generation);
}

async function pollLoop(g: PollerGlobal, generation: number): Promise<void> {
  if (generation !== g.generation) return;
  await pollOnce(g, generation);
  if (generation !== g.generation) return;
  // While backing off, the grown delay replaces the configured interval.
  const delayMs =
    g.state.backoffMs > 0 ? g.state.backoffMs : g.state.intervalMs;
  g.timer = setTimeout(() => {
    g.timer = null;
    void pollLoop(g, generation);
  }, delayMs);
}

/**
 * One tick, with the profile it belongs to PINNED for its whole duration.
 *
 * The database file and the cursor key are resolved once, here, before the
 * token is fetched — and every write inside `pollTick` targets that file
 * whatever the developer switches to while the tick runs (`withDbEnv` is
 * AsyncLocalStorage, so the pin survives the awaits and the deferred work
 * created inside it). Unpinned, each write re-resolved the ACTIVE profile:
 * clicking "Use" on another profile mid-tick filed profile A's events, and
 * the subscribers derived from them, into profile B's file — rows that
 * arrive only by webhook, mixed into an account they do not belong to with
 * nothing left able to separate them.
 */
async function pollOnce(g: PollerGlobal, generation: number): Promise<void> {
  const env = resolveDbEnv();
  const key = cursorKey(activeProfileIdSync());
  return withDbEnv(env, () => pollTick(g, generation, key));
}

async function pollTick(
  g: PollerGlobal,
  generation: number,
  cursorConfigKey: string,
): Promise<void> {
  try {
    const token = await getPayPalToken();
    // The window is fixed for the whole tick: every page is measured against
    // the watermark this poll STARTED from, and the watermark only moves once
    // the last page has been consumed (below). Advancing it mid-window would
    // re-classify the events still to come as history.
    const windowStartMs = g.newestSeenMs - OVERLAP_MS;
    const startTime = new Date(windowStartMs).toISOString();
    const envelopes = await fetchPayPalWebhookEventsRaw(token, startTime);
    if (generation !== g.generation) return;

    // Oldest first, so forwarded order matches creation order.
    const ordered = [...envelopes].sort((a, b) =>
      a.createTime.localeCompare(b.createTime),
    );

    let newestMs = g.newestSeenMs;

    for (const envelope of ordered) {
      if (generation !== g.generation) return;

      const createdMs = Date.parse(envelope.createTime);
      if (Number.isFinite(createdMs)) {
        // Events from before the window are history, not deliveries.
        if (createdMs < windowStartMs) continue;
        if (createdMs > newestMs) newestMs = createdMs;
      }

      // Dedup layer 3 (cross-mode), then layer 1 (durable PK) via
      // addEventIfNew below.
      if (await hasEventWithPayloadId(envelope.id)) continue;

      const rawBody = JSON.stringify(envelope.body);

      // PayPal never DELIVERED this event, so no PayPal signature exists.
      // Sign the forward with PayPal Emulator's documented offline scheme instead:
      // the recording proxy answers verify-webhook-signature for
      // PAYPAL-EMULATOR-POLL- transmission ids locally, so a handler that verifies
      // through PayPal Emulator's API base accepts (and can tamper-reject) polled
      // events exactly like pushed ones. Headers are stored on the event so
      // UI-driven retries re-forward the identical signed delivery.
      const transmissionId = `${POLL_TRANSMISSION_PREFIX}${envelope.id}`;
      const transmissionTime = nowIso();
      const deliveryHeaders: Record<string, string> = {
        "content-type": "application/json",
        "paypal-transmission-id": transmissionId,
        "paypal-transmission-time": transmissionTime,
        "paypal-transmission-sig": signWebhookDelivery(
          transmissionId,
          transmissionTime,
          rawBody,
        ),
        "paypal-auth-algo": "SHA256withRSA",
        "paypal-cert-url":
          "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42",
        "x-paypal-emulator-source": "poll",
      };

      // Polled events go through the same gate as every other delivery, so
      // there is exactly one place that decides what may reach the app. They
      // pass: PayPal Emulator fetched them from PayPal itself, over authenticated TLS.
      const decision = decideForward({
        verification: "polled",
        origin: "local",
      });

      const event: ReceivedEvent = {
        id: envelope.id,
        type: envelope.eventType,
        receivedAt: nowIso(),
        headers: deliveryHeaders,
        rawBody,
        forwarded: false,
        attempts: [],
        verification: "polled",
        // PayPal Emulator fetched this itself, outbound: nothing arrived at the tunnel,
        // so it carries the same origin as any other local delivery.
        origin: "local",
        forwardBlockReason: decision.blockReason,
        processed: false,
      };
      const isNew = await addEventIfNew(event);
      if (!isNew) continue;
      g.state.eventsSeen++;

      const forwardUrl = getForwardUrl();
      if (forwardUrl && decision.forward) {
        const result = await forwardToApp(
          forwardUrl,
          buildForwardHeaders(
            deliveryHeaders,
            {
              "x-paypal-emulator-signature-verification": "polled",
              "x-paypal-emulator-source": "poll",
            },
            // A polled event was pulled from PayPal's API, not delivered to
            // an endpoint, so no registration signed it and there is no id
            // to state. A receiver verifying one needs its own configured
            // webhook id.
            null,
          ),
          rawBody,
        );
        await addAttempt(envelope.id, result.attempt);
        if (result.ok) g.state.eventsForwarded++;
      }

      // Polled events are authentic by provenance (fetched from PayPal over
      // authenticated TLS) — apply state transitions like verified ones.
      // "Processed" is recorded separately from "forwarded": an event can be
      // applied to PayPal Emulator's tables while the app's handler rejected it. Any
      // PayPal read it needs asks with this tick's token, the profile the
      // tick polls as, not whichever profile is active by then. A throw is
      // logged with the id and type, never the body, and recorded as failed.
      const record: ProcessRecord = await processWebhookEvent(
        envelope.eventType,
        rawBody,
        async () => token,
      ).catch((error: unknown): ProcessRecord => {
        console.warn(
          "[paypal-emulator] webhook processing failed",
          { rowId: envelope.id, eventType: envelope.eventType },
          error,
        );
        return { outcome: "failed" };
      });
      try {
        // Explicit either way: "not applied" here means "tracked, and it did
        // not apply", which is a different statement from a NULL "unknown".
        await setProcessed(envelope.id, record);
      } catch (error) {
        // Bookkeeping only: logged, and never allowed to interrupt the
        // relay loop.
        console.warn(
          "[paypal-emulator] could not record webhook processing outcome",
          { rowId: envelope.id },
          error,
        );
      }
      eventBus.emit(WEBHOOK_RECEIVED);
      emitTransfer({ kind: "webhook", direction: "inbound", outcome: "ok" });
    }

    // Everything below belongs to the CURRENT profile's relay: the watermark
    // and the state fields are one shared slot, not per tick. A tick that
    // outlived its generation is finishing work for the profile the developer
    // switched away from, and `reanchorPolling` has already anchored that
    // slot on the NEW profile's stored cursor. Writing this tick's newest
    // into it moved the new profile's window forward to the old profile's
    // last event, so every event of the new app older than that was
    // classified as history and never relayed — silently and permanently,
    // which is the exact failure the per-profile cursor exists to prevent.
    // Its own persisted cursor is left where it was too: re-fetching one
    // window on the way back costs nothing, because dedup absorbs it.
    if (generation !== g.generation) return;

    // The whole window was consumed (every HATEOAS page, every event in
    // them), so the watermark may move — and is persisted, so a restart
    // resumes here instead of at "now".
    g.newestSeenMs = newestMs;
    try {
      await setConfig(cursorConfigKey, String(newestMs));
    } catch {
      // Bookkeeping only: a lost cursor costs one window of re-fetching,
      // which dedup absorbs — never a delivery.
    }

    g.state.lastPollAt = nowIso();
    g.state.lastError = null;
    g.state.consecutiveFailures = 0;
    g.state.backoffMs = 0;
  } catch (err) {
    if (generation !== g.generation) return;
    g.state.lastPollAt = nowIso();
    g.state.lastError =
      err instanceof Error ? err.message : "Polling PayPal failed";
    // Keep polling, but slower every time: a sustained 429 or outage
    // re-requested every tick is what earns the next rate limit. Doubling
    // from the configured interval, capped at MAX_INTERVAL_MS, and never
    // sooner than the Retry-After PayPal sent with the refusal.
    g.state.consecutiveFailures++;
    const advised = err instanceof PayPalApiError ? (err.retryAfterMs ?? 0) : 0;
    const grown = g.state.intervalMs * 2 ** g.state.consecutiveFailures;
    g.state.backoffMs = Math.min(Math.max(grown, advised), MAX_INTERVAL_MS);
  }
}
