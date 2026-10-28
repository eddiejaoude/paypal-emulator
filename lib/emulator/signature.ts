import "server-only";

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import {
  MOCK_DELIVERY_ID_PREFIX,
  MOCK_EVENT_ID_PREFIX,
} from "@/lib/webhook-store";
import {
  CERT_PATH,
  signWithCertificateKey,
  verifyWithCertificateKey,
} from "@/lib/emulator/cert";
import { isLocalOrigin } from "@/lib/request-origin";

/**
 * Offline webhook signing — TWO schemes, because PayPal documents two ways to
 * authenticate a delivery and a handler may implement either.
 *
 * 1. THE CERTIFICATE SCHEME (what emulator deliveries carry).
 *    PayPal's self-verification method: `SHA256withRSA` over
 *    `transmission_id|transmission_time|webhook_id|crc32(body)`, checked
 *    against the certificate named by `PAYPAL-CERT-URL`. The emulator signs
 *    with a real per-install RSA key (lib/emulator/cert.ts) and serves the
 *    certificate, so PayPal's official Node listener sample — unmodified —
 *    verifies a local delivery and rejects a tampered one.
 *    https://developer.paypal.com/api/rest/webhooks/rest/#link-selfverificationmethod
 *
 * 2. THE PAYPAL EMULATOR HMAC (poll-mode forwards, replayed samples).
 *    A polled event was never delivered and a replayed sample was never
 *    signed by PayPal, so there is nothing to pass through: PayPal Emulator signs
 *    those forwards itself with a deterministic HMAC, and its verify
 *    endpoint recomputes it — an untampered forward verifies SUCCESS, any
 *    modification verifies FAILURE.
 *
 *      sig = HMAC-SHA256(
 *        key  = "paypal-emulator-offline-signing-key",
 *        data = `${transmission_id}|${transmission_time}|${sha256hex(rawBody)}`
 *      )
 *
 *    The key is a documented contract, not a secret (this is an emulator —
 *    the point is tamper-detection mechanics, not security), which is why it
 *    is only ever trusted for a delivery that arrived on loopback.
 *
 * Both verifiers take the EXACT bytes that were delivered where they can. The
 * postback endpoint gets a parsed body instead and re-serialises it with
 * JSON.stringify, which matches because PayPal Emulator always delivers compact JSON —
 * the same assumption PayPal's docs warn about ("do not parse the body to an
 * array/object and then re-stringify it") and the reason the receive path
 * keeps the raw string.
 */

// ─── The certificate scheme — PayPal's self-verification method ─────────────

/**
 * The value of `PAYPAL-AUTH-ALGO` on every PayPal delivery, and the algorithm
 * a handler is told to expect: RSASSA-PKCS1-v1_5 with SHA-256.
 */
export const PAYPAL_AUTH_ALGO = "SHA256withRSA";

const CRC32_POLYNOMIAL_REVERSED = 0xedb88320;

let crcTable: Int32Array | null = null;

/**
 * CRC-32 (ISO-HDLC — the zlib/`buffer-crc32` one), unsigned, over the body's
 * UTF-8 bytes. PayPal's signed string carries it "in decimal form", computed
 * from the ORIGINAL raw body: the checksum is the only part of the string
 * that depends on the payload, so it is what makes tampering detectable.
 */
export function crc32(rawBody: string): number {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let index = 0; index < 256; index += 1) {
      let value = index;
      for (let bit = 0; bit < 8; bit += 1) {
        value =
          value & 1 ? (value >>> 1) ^ CRC32_POLYNOMIAL_REVERSED : value >>> 1;
      }
      crcTable[index] = value;
    }
  }
  let crc = -1;
  for (const byte of Buffer.from(rawBody, "utf8")) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]!;
  }
  return (crc ^ -1) >>> 0;
}

/**
 * The exact string PayPal signs:
 * `transmission_id|transmission_time|webhook_id|crc32(body)`.
 *
 * The webhook id is NOT in the delivery — a listener supplies the id of the
 * endpoint it subscribed with — which is precisely why it belongs in the
 * signature: a delivery meant for another endpoint cannot be replayed at
 * yours.
 */
export function paypalSignedString(fields: {
  transmissionId: string;
  transmissionTime: string;
  webhookId: string;
  rawBody: string;
}): string {
  return `${fields.transmissionId}|${fields.transmissionTime}|${fields.webhookId}|${crc32(fields.rawBody)}`;
}

/** Sign a delivery as PayPal does. `rawBody` is the exact string POSTed. */
export function signCertDelivery(fields: {
  transmissionId: string;
  transmissionTime: string;
  webhookId: string;
  rawBody: string;
}): string {
  return signWithCertificateKey(paypalSignedString(fields));
}

/**
 * Check a delivery against the certificate scheme. Returns false for a
 * missing field rather than verifying an empty string — a delivery with no
 * signature has not been verified, and must never look as if it had.
 */
export function verifyCertDelivery(fields: {
  transmissionId: string;
  transmissionTime: string;
  transmissionSig: string;
  webhookId: string;
  rawBody: string;
}): boolean {
  if (
    !fields.transmissionId ||
    !fields.transmissionTime ||
    !fields.transmissionSig ||
    !fields.webhookId
  ) {
    return false;
  }
  return verifyWithCertificateKey(
    paypalSignedString(fields),
    fields.transmissionSig,
  );
}

/**
 * True when `PAYPAL-CERT-URL` names the EMULATOR's certificate route, which
 * is what says "check this delivery with the certificate scheme".
 *
 * Two conditions, both required: PayPal's certs path, and a loopback host.
 * The path alone would match `https://api.sandbox.paypal.com/v1/notifications/certs/…`
 * — a real PayPal delivery, whose signature only PayPal's certificate can
 * check — and the host alone would match any local URL.
 */
export function isEmulatorCertUrl(certUrl: string): boolean {
  if (!certUrl.includes(`/${CERT_PATH}/`)) return false;
  return isLocalOrigin(certUrl);
}

// ─── The PayPal Emulator HMAC — poll-mode forwards and replayed samples ──────────────

export const PAYPAL_EMULATOR_SIGNING_KEY =
  "paypal-emulator-offline-signing-key";

/**
 * Transmission-id prefix for poll-mode forwards. PayPal never delivered a
 * polled event, so PayPal Emulator signs the forward itself (same scheme as above) —
 * and the recording proxy recognises this prefix on verify-webhook-signature
 * calls and answers them locally, so a handler that verifies through
 * PayPal Emulator's API base behaves EXACTLY as it does for pushed deliveries.
 */
export const POLL_TRANSMISSION_PREFIX = "PAYPAL-EMULATOR-POLL-";

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Sign a delivery. `rawBody` must be the exact string that is POSTed. */
export function signWebhookDelivery(
  transmissionId: string,
  transmissionTime: string,
  rawBody: string,
): string {
  return createHmac("sha256", PAYPAL_EMULATOR_SIGNING_KEY)
    .update(`${transmissionId}|${transmissionTime}|${sha256Hex(rawBody)}`)
    .digest("hex");
}

/**
 * True when a transmission id is one PAYPAL EMULATOR issued — an emulator/simulator
 * delivery (WH-MOCK-…), a poll-mode forward (PAYPAL-EMULATOR-POLL-…), or a seeded
 * sample (MOCK-RCV-…). Only these carry a PayPal Emulator HMAC, so only these are
 * worth checking against the offline scheme; a replayed REAL PayPal delivery
 * carries a PayPal signature that only PayPal can verify, and must not be
 * mistaken for a tampered PayPal Emulator one.
 */
export function isPayPalEmulatorTransmissionId(
  transmissionId: string,
): boolean {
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
 * original because PayPal Emulator always delivers compact JSON and JS JSON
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
