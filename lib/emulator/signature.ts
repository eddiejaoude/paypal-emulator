import "server-only";

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import {
  MOCK_DELIVERY_ID_PREFIX,
  MOCK_EVENT_ID_PREFIX,
} from "@/lib/webhook-store";

/**
 * Offline webhook signing.
 *
 * Real integrations verify every delivery by POSTing it to PayPal's
 * verify-webhook-signature endpoint — which means the rejection path is
 * exactly as important as the happy path, and an emulator that always
 * answers SUCCESS makes it untestable. Instead, Studio signs every mock
 * delivery it emits with a deterministic HMAC, and the emulator's verify
 * endpoint recomputes it: an untampered delivery verifies SUCCESS, and any
 * modification — payload, transmission id, timestamp — verifies FAILURE,
 * just like production.
 *
 * The scheme is a documented contract, not a secret (this is an emulator —
 * the point is tamper-detection mechanics, not security):
 *
 *   sig = HMAC-SHA256(
 *     key  = "paypal-studio-offline-signing-key",
 *     data = `${transmission_id}|${transmission_time}|${sha256hex(rawBody)}`
 *   )
 *
 * where rawBody is the exact JSON body that was delivered. The verify
 * endpoint reconstructs it as JSON.stringify(webhook_event) — pass the
 * parsed body you received, unmodified, exactly as with real PayPal.
 */

export const STUDIO_SIGNING_KEY = "paypal-studio-offline-signing-key";

/**
 * Transmission-id prefix for poll-mode forwards. PayPal never delivered a
 * polled event, so Studio signs the forward itself (same scheme as above) —
 * and the recording proxy recognises this prefix on verify-webhook-signature
 * calls and answers them locally, so a handler that verifies through
 * Studio's API base behaves EXACTLY as it does for pushed deliveries.
 */
export const POLL_TRANSMISSION_PREFIX = "STUDIO-POLL-";

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Sign a delivery. `rawBody` must be the exact string that is POSTed. */
export function signWebhookDelivery(
  transmissionId: string,
  transmissionTime: string,
  rawBody: string,
): string {
  return createHmac("sha256", STUDIO_SIGNING_KEY)
    .update(`${transmissionId}|${transmissionTime}|${sha256Hex(rawBody)}`)
    .digest("hex");
}

/**
 * True when a transmission id is one STUDIO issued — an emulator/simulator
 * delivery (WH-MOCK-…), a poll-mode forward (STUDIO-POLL-…), or a seeded
 * sample (MOCK-RCV-…). Only these carry a Studio HMAC, so only these are
 * worth checking against the offline scheme; a replayed REAL PayPal delivery
 * carries a PayPal signature that only PayPal can verify, and must not be
 * mistaken for a tampered Studio one.
 */
export function isStudioTransmissionId(transmissionId: string): boolean {
  return (
    transmissionId.startsWith(POLL_TRANSMISSION_PREFIX) ||
    transmissionId.startsWith(MOCK_DELIVERY_ID_PREFIX) ||
    transmissionId.startsWith(MOCK_EVENT_ID_PREFIX)
  );
}

/**
 * Check a delivery against the offline scheme using the EXACT body bytes that
 * were received, rather than a re-serialised parse — the receive path has the
 * raw string, so it can compare what was actually signed.
 */
export function verifyRawDelivery(fields: {
  transmissionId: string;
  transmissionTime: string;
  transmissionSig: string;
  rawBody: string;
}): boolean {
  if (
    !fields.transmissionId ||
    !fields.transmissionTime ||
    !fields.transmissionSig
  ) {
    return false;
  }
  const expected = signWebhookDelivery(
    fields.transmissionId,
    fields.transmissionTime,
    fields.rawBody,
  );
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(String(fields.transmissionSig), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Recompute and compare a delivery's signature. `webhookEvent` is the parsed
 * body the caller received; it is re-serialised compactly, which matches the
 * original because Studio always delivers compact JSON and JS JSON
 * round-trips preserve key order.
 */
export function verifyWebhookDelivery(fields: {
  transmissionId: string;
  transmissionTime: string;
  transmissionSig: string;
  webhookEvent: unknown;
}): boolean {
  if (
    !fields.transmissionId ||
    !fields.transmissionTime ||
    !fields.transmissionSig ||
    fields.webhookEvent === undefined
  ) {
    return false;
  }
  const expected = signWebhookDelivery(
    fields.transmissionId,
    fields.transmissionTime,
    JSON.stringify(fields.webhookEvent),
  );
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(String(fields.transmissionSig), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
