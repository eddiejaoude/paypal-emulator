import "server-only";

import type { ForwardAttempt } from "@/lib/webhook-store";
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
// PayPal's webhook delivery is at-least-once and unordered. Studio's was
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

export type DeliveryMode = "normal" | "duplicate" | "out-of-order" | "delayed";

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
 * What actually goes over the wire, from what the caller asked to send.
 *
 * Pure, and separate from the POSTing, because the interesting part of an
 * unhappy delivery is the SEQUENCE: `duplicate` sends each item twice,
 * `out-of-order` sends them last-first, and the other two send them once in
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
  attempt: ForwardAttempt;
}

/**
 * `timeoutMs` defaults to FORWARD_TIMEOUT_MS. The tunnel path passes less
 * when PayPal's acknowledgment window has less than that left, because the
 * app's answer is what PayPal is told (lib/webhook-ingest.ts, #345).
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
    trigger: headers["x-studio-retry"] ? "retry" : "delivery",
  };
  try {
    const controller = new AbortController();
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
      attempt: {
        timestamp: nowIso(),
        targetUrl,
        status: res.status,
        latencyMs: Date.now() - start,
        ...sent,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Network error";
    const error = message.includes("abort")
      ? `Request timed out after ${Number((timeoutMs / 1000).toFixed(1))}s`
      : message;
    return {
      ok: false,
      status: null,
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
 * through so the app can verify the delivery itself, plus Studio's markers.
 *
 * `x-studio-webhook-id` states the endpoint id the delivery was SIGNED as.
 * PayPal's certificate scheme signs that id and sends no header for it, so a
 * receiver has no way to learn it from the wire: an emulator delivery states
 * it in its own source headers, and a real PayPal one arrives with nothing.
 * `verificationWebhookId` is the id Studio resolved and stored for that
 * delivery (`ReceivedEvent.verificationWebhookId`), so passing it closes the
 * gap for tunnel traffic without the developer configuring anything.
 *
 * The stored id WINS over a source header. They can only disagree when a
 * sender made up an `x-studio-webhook-id`, and the stored one is the id
 * Studio checked the delivery against, whatever verdict that produced.
 *
 * It is per delivery, never the currently registered endpoint: the id is
 * inside the signature, so re-stating a newer registration on an older
 * delivery would turn a valid signature into a forgery.
 *
 * Required, not defaulted: every caller has to answer for the id, so a new
 * forwarding path cannot omit it by accident. `null` is the honest answer
 * where Studio has none, which is a polled event and a row stored before
 * the id was recorded.
 */
export function buildForwardHeaders(
  source: Record<string, string>,
  extra: Record<string, string>,
  verificationWebhookId: string | null,
): Record<string, string> {
  const webhookId = verificationWebhookId ?? source["x-studio-webhook-id"];
  return {
    "content-type": source["content-type"] ?? "application/json",
    "paypal-transmission-id": source["paypal-transmission-id"] ?? "",
    "paypal-transmission-sig": source["paypal-transmission-sig"] ?? "",
    "paypal-transmission-time": source["paypal-transmission-time"] ?? "",
    "paypal-cert-url": source["paypal-cert-url"] ?? "",
    "paypal-auth-algo": source["paypal-auth-algo"] ?? "",
    ...(webhookId ? { "x-studio-webhook-id": webhookId } : {}),
    "x-studio-forwarded": "1",
    ...extra,
  };
}
