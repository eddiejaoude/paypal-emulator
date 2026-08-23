/**
 * Poll-mode webhook relay ("pull mode") — the tunnel alternative.
 *
 * Instead of exposing a public URL for PayPal to push to, Studio polls
 * PayPal's webhook-events API and feeds anything new through the SAME
 * pipeline as tunnel deliveries: store in SQLite, forward to
 * STUDIO_FORWARD_URL, apply state transitions, notify the UI. No inbound
 * connectivity, no cloudflared — it works on locked-down networks.
 *
 * Dedup, in three layers (events must never be forwarded twice):
 *   1. Rows are keyed by PayPal's globally-unique EVENT id (WH-…) via
 *      addEventIfNew — re-fetching the same event across polls and across
 *      Studio restarts is a durable, DB-enforced no-op.
 *   2. A session watermark (poll start, advancing with the newest seen
 *      create_time) bounds each fetch, re-requesting a 60s overlap so clock
 *      skew can't drop events; the overlap is absorbed by layer 1.
 *   3. hasEventWithPayloadId() catches the tunnel↔poll transition window:
 *      tunnel deliveries key rows by TRANSMISSION id, so the primary key
 *      alone can't see that a pushed delivery and a polled fetch are the
 *      same logical event.
 *
 * Trust model: polled events carry verification "polled" — Studio fetched
 * them from PayPal over authenticated TLS, so they're authentic by
 * provenance and safe to act on, but there was no delivery to
 * signature-check, so a forwarded copy can never pass the app's own
 * verify-webhook-signature call. The forward headers say so.
 *
 * Concurrency mirrors lib/tunnel.ts: a generation counter bumped on every
 * start/stop invalidates in-flight polls, and the next poll is scheduled
 * only after the previous one completes — polls never overlap.
 */

import "server-only";

import { getForwardUrl, hasCredentials, isOffline } from "@/lib/env";
import { getPayPalToken, fetchPayPalWebhookEventsRaw } from "@/lib/paypal-api";
import {
  addEventIfNew,
  addAttempt,
  hasEventWithPayloadId,
  setProcessed,
  type ReceivedEvent,
} from "@/lib/webhook-store";
import { decideForward } from "@/lib/webhook-policy";
import { forwardToApp, buildForwardHeaders } from "@/lib/forward";
import { processWebhookEvent } from "@/lib/webhook-processing";
import {
  signWebhookDelivery,
  POLL_TRANSMISSION_PREFIX,
} from "@/lib/emulator/signature";
import { eventBus, WEBHOOK_RECEIVED } from "@/lib/event-bus";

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
}

const DEFAULT_INTERVAL_MS = 10_000;
const MIN_INTERVAL_MS = 2_000;
const MAX_INTERVAL_MS = 60_000;
/** Re-request this much history each poll — clock-skew safety; deduped away. */
const OVERLAP_MS = 60_000;

interface PollerGlobal {
  state: PollerState;
  /** Bumped on every start/stop; stale async continuations bail out. */
  generation: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** Newest create_time seen (ms since epoch) — the fetch window's anchor. */
  newestSeenMs: number;
}

declare global {
  var __studioPoller: PollerGlobal | undefined;
}

function resolveIntervalMs(): number {
  const raw = Number(process.env.STUDIO_POLL_INTERVAL_MS);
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
  };
}

function getGlobal(): PollerGlobal {
  if (!globalThis.__studioPoller) {
    globalThis.__studioPoller = {
      state: idleState(),
      generation: 0,
      timer: null,
      newestSeenMs: 0,
    };
  }
  return globalThis.__studioPoller;
}

/** Snapshot of the current poller state. */
export function getPollerState(): PollerState {
  return { ...getGlobal().state };
}

/**
 * Start polling. Events created BEFORE this moment are history (inspect them
 * via sync), not deliveries — like starting a tunnel, relaying begins now.
 * Refuses offline (emulator events already flow locally) and without
 * credentials; the refusal lands in lastError for the UI.
 */
export async function startPolling(): Promise<PollerState> {
  const g = getGlobal();
  if (g.state.active) return getPollerState();

  if (!hasCredentials()) {
    g.state = {
      ...idleState(),
      lastError:
        "Polling needs PayPal credentials — add PAYPAL_CLIENT_ID and " +
        "PAYPAL_CLIENT_SECRET to .env.local first.",
    };
    return getPollerState();
  }
  if (await isOffline()) {
    g.state = {
      ...idleState(),
      lastError:
        "Polling is online-only. Offline, the emulator already delivers " +
        "events straight to your forward URL — there is nothing to poll.",
    };
    return getPollerState();
  }

  const generation = ++g.generation;
  g.state = { ...idleState(), active: true };
  g.newestSeenMs = Date.now();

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

async function pollLoop(g: PollerGlobal, generation: number): Promise<void> {
  if (generation !== g.generation) return;
  await pollOnce(g, generation);
  if (generation !== g.generation) return;
  g.timer = setTimeout(() => {
    g.timer = null;
    void pollLoop(g, generation);
  }, g.state.intervalMs);
}

async function pollOnce(g: PollerGlobal, generation: number): Promise<void> {
  try {
    const token = await getPayPalToken();
    const startTime = new Date(g.newestSeenMs - OVERLAP_MS).toISOString();
    const envelopes = await fetchPayPalWebhookEventsRaw(token, startTime);
    if (generation !== g.generation) return;

    // Oldest first, so forwarded order matches creation order.
    const ordered = [...envelopes].sort((a, b) =>
      a.createTime.localeCompare(b.createTime),
    );

    for (const envelope of ordered) {
      if (generation !== g.generation) return;

      const createdMs = Date.parse(envelope.createTime);
      if (Number.isFinite(createdMs) && createdMs > g.newestSeenMs) {
        g.newestSeenMs = createdMs;
      }
      // Events from before this session started are history, not deliveries.
      if (
        Number.isFinite(createdMs) &&
        createdMs < g.newestSeenMs - OVERLAP_MS
      ) {
        continue;
      }

      // Dedup layer 3 (cross-mode), then layer 1 (durable PK) via
      // addEventIfNew below.
      if (await hasEventWithPayloadId(envelope.id)) continue;

      const rawBody = JSON.stringify(envelope.body);

      // PayPal never DELIVERED this event, so no PayPal signature exists.
      // Sign the forward with Studio's documented offline scheme instead:
      // the recording proxy answers verify-webhook-signature for
      // STUDIO-POLL- transmission ids locally, so a handler that verifies
      // through Studio's API base accepts (and can tamper-reject) polled
      // events exactly like pushed ones. Headers are stored on the event so
      // UI-driven retries re-forward the identical signed delivery.
      const transmissionId = `${POLL_TRANSMISSION_PREFIX}${envelope.id}`;
      const transmissionTime = new Date().toISOString();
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
        "x-studio-source": "poll",
      };

      // Polled events go through the same gate as every other delivery, so
      // there is exactly one place that decides what may reach the app. They
      // pass: Studio fetched them from PayPal itself, over authenticated TLS.
      const decision = decideForward({
        verification: "polled",
        origin: "local",
      });

      const event: ReceivedEvent = {
        id: envelope.id,
        type: envelope.eventType,
        receivedAt: new Date().toISOString(),
        headers: deliveryHeaders,
        rawBody,
        forwarded: false,
        attempts: [],
        verification: "polled",
        // Studio fetched this itself, outbound: nothing arrived at the tunnel,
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
          buildForwardHeaders(deliveryHeaders, {
            "x-studio-signature-verification": "polled",
            "x-studio-source": "poll",
          }),
          rawBody,
        );
        await addAttempt(envelope.id, result.attempt);
        if (result.ok) g.state.eventsForwarded++;
      }

      // Polled events are authentic by provenance (fetched from PayPal over
      // authenticated TLS) — apply state transitions like verified ones.
      // "Processed" is recorded separately from "forwarded": an event can be
      // applied to Studio's tables while the app's handler rejected it.
      const processed = await processWebhookEvent(envelope.eventType, rawBody)
        .then(() => true)
        .catch(() => false);
      try {
        // Explicit either way: false here means "tracked, and it did not
        // apply", which is a different statement from a NULL "unknown".
        await setProcessed(envelope.id, processed);
      } catch {
        // Bookkeeping only — never let it interrupt the relay loop.
      }
      eventBus.emit(WEBHOOK_RECEIVED);
    }

    g.state.lastPollAt = new Date().toISOString();
    g.state.lastError = null;
  } catch (err) {
    if (generation !== g.generation) return;
    g.state.lastPollAt = new Date().toISOString();
    g.state.lastError =
      err instanceof Error ? err.message : "Polling PayPal failed";
    // Keep polling — the next tick retries; the error shows in the chip.
  }
}
