import "server-only";

import type { ForwardAttempt } from "@/lib/webhook-store";

/**
 * Shared webhook-forwarding client.
 *
 * One implementation of "POST this webhook body to the developer's app with a
 * 5s ceiling and record what happened" — used by the tunnel route (initial
 * delivery + UI-driven retry) and the emulator's own deliveries, so the
 * timeout, error normalisation, and attempt shape can never drift apart.
 */

export const FORWARD_TIMEOUT_MS = 5_000;

export interface ForwardResult {
  /** True when the app ACCEPTED the event (2xx). */
  ok: boolean;
  status: number | null;
  attempt: ForwardAttempt;
}

export async function forwardToApp(
  targetUrl: string,
  headers: Record<string, string>,
  body: string,
): Promise<ForwardResult> {
  const start = Date.now();
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FORWARD_TIMEOUT_MS);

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
        timestamp: new Date().toISOString(),
        targetUrl,
        status: res.status,
        latencyMs: Date.now() - start,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Network error";
    const error = message.includes("abort")
      ? `Request timed out after ${FORWARD_TIMEOUT_MS / 1000}s`
      : message;
    return {
      ok: false,
      status: null,
      attempt: {
        timestamp: new Date().toISOString(),
        targetUrl,
        status: null,
        latencyMs: Date.now() - start,
        error,
      },
    };
  }
}

/**
 * Build the forward headers: content-type, PayPal's signature headers passed
 * through so the app can verify the delivery itself, plus Studio's markers.
 *
 * `x-studio-webhook-id` rides along ONLY when the source delivery carried one
 * (an emulator delivery does; a real PayPal one has no such header). PayPal's
 * certificate scheme signs the webhook id, so a handler needs to know which
 * id to check against — and a re-forward of a stored delivery has to state
 * the same one, or the signature it re-presents would look forged.
 */
export function buildForwardHeaders(
  source: Record<string, string>,
  extra: Record<string, string> = {},
): Record<string, string> {
  const webhookId = source["x-studio-webhook-id"];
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
