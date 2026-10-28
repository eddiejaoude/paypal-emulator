import "server-only";

import type { ForwardAttempt } from "@/lib/webhook-store";
import type { FaultCase } from "@/lib/webhook-policy";
import { nowIso } from "@/lib/now";

/**
 * Shared webhook-forwarding client.
 *
 * One implementation of "POST this webhook body to the developer's app within
 * a per-call timeout (at most FORWARD_TIMEOUT_MS) and record what happened"
 * — used by the tunnel route (initial delivery, PayPal's redeliveries and
 * the UI-driven retry) and the emulator's own deliveries, so the timeout,
 * error normalisation, and attempt shape can never drift apart.
 */

export const FORWARD_TIMEOUT_MS = 5_000;

// ─── Unhappy delivery ────────────────────────────────────────────────────────
//
// PayPal's webhook delivery is at-least-once and unordered. PayPal Emulator's was
// neither: every simulated journey delivered each event exactly once, in the
// order it happened, so a handler with no de-duplication and a handler with
// perfect de-duplication behaved identically — and the difference only
// surfaced in production, as a double-shipped order or a subscription
// reactivated by a stale CANCELLED that arrived last.
//
// These modes make the three ways real delivery goes wrong reproducible:
//
//   duplicate      the same event, twice, with the SAME id — the redelivery
//                  PayPal makes when it is unsure the first one landed.
//   out-of-order   two events delivered in the reverse of the order they
//                  happened in.
//   delayed        one event held back, so it arrives after whatever the
//                  handler did next.
//
// https://developer.paypal.com/api/rest/webhooks/
//
// The fault cases (#359, FaultCase in lib/webhook-policy.ts) are the other
// half: a delivery that never arrives, a receiver cut off at a deadline, a
// stale transmission time, a tampered body and a forged signature. Each is
// one event, delivered at most once, so `deliveryOrder` treats them as it
// treats `normal`; what they change is the delivery itself
// (deliverFaultCase in lib/emulator/events.ts).

export type DeliveryMode =
  "normal" | "duplicate" | "out-of-order" | "delayed" | FaultCase;

export interface DeliveryOptions {
  mode?: DeliveryMode;
  /** How long `delayed` holds the delivery back. */
  delaySeconds?: number;
}

/**
 * The longest a delayed delivery can be held. A minute is past every
 * "surely the webhook arrived by now" assumption worth testing, and short
 * enough that a forgotten delivery still lands within one sitting.
 */
export const MAX_DELIVERY_DELAY_SECONDS = 60;

/**
 * The longest a `receiver-timeout` delivery waits. The ordinary ceiling, so a
 * fault case can shorten the wait but never leave a request open longer than
 * any other delivery does.
 */
export const MAX_RECEIVER_TIMEOUT_SECONDS = FORWARD_TIMEOUT_MS / 1000;

/**
 * A requested receiver deadline as whole seconds in [1, MAX]. Anything that
 * is not a finite number (the value arrives through a Server Action) gets the
 * Test Lab's default of 2s rather than a NaN deadline.
 */
export function receiverTimeoutSeconds(requested: number | undefined): number {
  const seconds =
    requested !== undefined && Number.isFinite(requested) ? requested : 2;
  return Math.min(
    MAX_RECEIVER_TIMEOUT_SECONDS,
    Math.max(1, Math.round(seconds)),
  );
}

/**
 * How far before the delivery a `stale-timestamp` delivery says it was
 * transmitted. An hour is well past any freshness window a handler would
 * choose.
 */
export const STALE_TRANSMISSION_AGE_MS = 60 * 60 * 1000;

/**
 * What actually goes over the wire, from what the caller asked to send.
 *
 * Pure, and separate from the POSTing, because the interesting part of an
 * unhappy delivery is the SEQUENCE: `duplicate` sends each item twice,
 * `out-of-order` sends them last-first, and every other mode sends them once in
 * order. Everything downstream — signing, storing, the attempt rows the
 * Webhooks feed shows — just walks the list this returns.
 */
export function deliveryOrder<T>(items: readonly T[], mode: DeliveryMode): T[] {
  if (mode === "duplicate") return items.flatMap((item) => [item, item]);
  if (mode === "out-of-order") return [...items].reverse();
  return [...items];
}

export interface ForwardResult {
  /** True when the app ACCEPTED the event (2xx). */
  ok: boolean;
  status: number | null;
  /** True when PayPal Emulator gave up waiting at the deadline. */
  timedOut: boolean;
  attempt: ForwardAttempt;
}

/**
 * POST a delivery. `timeoutMs` is the deadline, FORWARD_TIMEOUT_MS unless a
 * `receiver-timeout` fault case asks for a shorter one, or the tunnel path
 * passes less because PayPal's acknowledgment window has less than that
 * left: the app's answer is what PayPal is told (lib/webhook-ingest.ts,
 * #345). Either way the request is aborted there, so nothing is left running
 * in the background.
 *
 * The attempt records which delivery went out, read from the headers that
 * went on the wire, so every path labels its attempts the same way and the
 * feed can tell PayPal's redelivery from the original and from a retry.
 */
export async function forwardToApp(
  targetUrl: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number = FORWARD_TIMEOUT_MS,
): Promise<ForwardResult> {
  const start = Date.now();
  const sent: Pick<ForwardAttempt, "transmissionId" | "trigger"> = {
    ...(headers["paypal-transmission-id"]
      ? { transmissionId: headers["paypal-transmission-id"] }
      : {}),
    trigger: headers["x-paypal-emulator-retry"] ? "retry" : "delivery",
  };
  const controller = new AbortController();
  try {
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    const res = await fetch(targetUrl, {
      method: "POST",
      headers,
      body,
      cache: "no-store",
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    return {
      ok: res.ok,
      status: res.status,
      timedOut: false,
      attempt: {
        timestamp: nowIso(),
        targetUrl,
        status: res.status,
        latencyMs: Date.now() - start,
        ...sent,
      },
    };
  } catch (err) {
    // The signal, not the error text, says whether the deadline fired: a
    // transport error that merely mentions "abort" is not a timeout.
    const timedOut = controller.signal.aborted;
    const error = timedOut
      ? `Request timed out after ${Number((timeoutMs / 1000).toFixed(1))}s`
      : err instanceof Error
        ? err.message
        : "Network error";
    return {
      ok: false,
      status: null,
      timedOut,
      attempt: {
        timestamp: nowIso(),
        targetUrl,
        status: null,
        latencyMs: Date.now() - start,
        error,
        ...sent,
      },
    };
  }
}

/**
 * Build the forward headers: content-type, PayPal's signature headers passed
 * through so the app can verify the delivery itself, plus PayPal Emulator's markers.
 *
 * `x-paypal-emulator-webhook-id` states the endpoint id the delivery was SIGNED as.
 * PayPal's certificate scheme signs that id and sends no header for it, so a
 * receiver has no way to learn it from the wire: an emulator delivery states
 * it in its own source headers, and a real PayPal one arrives with nothing.
 * `verificationWebhookId` is the id PayPal Emulator resolved and stored for that
 * delivery (`ReceivedEvent.verificationWebhookId`), so passing it closes the
 * gap for tunnel traffic without the developer configuring anything.
 *
 * The stored id WINS over a source header. They can only disagree when a
 * sender made up an `x-paypal-emulator-webhook-id`, and the stored one is the id
 * PayPal Emulator checked the delivery against, whatever verdict that produced.
 *
 * It is per delivery, never the currently registered endpoint: the id is
 * inside the signature, so re-stating a newer registration on an older
 * delivery would turn a valid signature into a forgery.
 *
 * Required, not defaulted: every caller has to answer for the id, so a new
 * forwarding path cannot omit it by accident. `null` is the honest answer
 * where PayPal Emulator has none, which is a polled event and a row stored before
 * the id was recorded.
 */
export function buildForwardHeaders(
  source: Record<string, string>,
  extra: Record<string, string>,
  verificationWebhookId: string | null,
): Record<string, string> {
  const webhookId =
    verificationWebhookId ?? source["x-paypal-emulator-webhook-id"];
  return {
    "content-type": source["content-type"] ?? "application/json",
    "paypal-transmission-id": source["paypal-transmission-id"] ?? "",
    "paypal-transmission-sig": source["paypal-transmission-sig"] ?? "",
    "paypal-transmission-time": source["paypal-transmission-time"] ?? "",
    "paypal-cert-url": source["paypal-cert-url"] ?? "",
    "paypal-auth-algo": source["paypal-auth-algo"] ?? "",
    ...(webhookId ? { "x-paypal-emulator-webhook-id": webhookId } : {}),
    "x-paypal-emulator-forwarded": "1",
    ...extra,
  };
}
