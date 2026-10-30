import "server-only";

import {
  crc32,
  isEmulatorCertUrl,
  PAYPAL_AUTH_ALGO,
} from "@/lib/emulator/signature";
import type { ForwardAttempt } from "@/lib/webhook-store";
import type {
  FaultCase,
  VerificationFailureReason,
} from "@/lib/webhook-policy";

/**
 * Why a verify-webhook-signature call answered FAILURE (#1268), worked out
 * from the delivery PayPal Emulator signed.
 *
 * PayPal answers a bare `{"verification_status":"FAILURE"}`, and so does the
 * emulator: the wire body is the contract. But the emulator holds the very
 * delivery the handler is asking about, so it can say WHICH field the
 * handler got wrong, and the most asked PayPal webhook question is exactly
 * that (https://stackoverflow.com/questions/66856761). The answer rides in
 * the `x-paypal-emulator-verification-reason` header and PayPal Emulator's
 * own UI, never in the body.
 *
 * Pure: the caller finds the delivery (lib/handler-verification.ts) and
 * hands it in. The reason codes and their sentences live in
 * lib/webhook-policy.ts, which the drawers import in the browser; this file
 * reaches the signing module and so stays on the server.
 */

/** The seven fields of a verify-webhook-signature request, as strings. */
export interface VerifyPostback {
  authAlgo: string;
  certUrl: string;
  transmissionId: string;
  transmissionSig: string;
  transmissionTime: string;
  webhookId: string;
  /** The parsed `webhook_event`, exactly as the caller sent it. */
  webhookEvent: unknown;
}

/**
 * What the diagnosis reads of a delivery. A stored `ReceivedEvent` is one,
 * and so is a forward still on the wire (lib/handler-verification.ts), which
 * has no row yet: a handler usually verifies before it answers.
 */
export interface DiagnosableDelivery {
  headers: Readonly<Record<string, string>>;
  rawBody: string;
  attempts: ReadonlyArray<Pick<ForwardAttempt, "transmissionId">>;
  faultCase?: FaultCase | null;
  verificationWebhookId?: string | null;
}

/** True when this delivery went out carrying `transmissionId`. */
function carried(
  delivery: DiagnosableDelivery,
  transmissionId: string,
): boolean {
  return (
    delivery.headers["paypal-transmission-id"] === transmissionId ||
    delivery.attempts.some(
      (attempt) => attempt.transmissionId === transmissionId,
    )
  );
}

/**
 * Of the deliveries that carry the asked-about event id, the one the call is
 * about: the one that went out with its transmission id, else the first, so
 * a wrong transmission id is reported as that rather than as an unknown
 * event. Null when there is none at all.
 */
export function pickDelivery<T extends DiagnosableDelivery>(
  candidates: readonly T[],
  transmissionId: string,
): T | null {
  return (
    candidates.find((delivery) => carried(delivery, transmissionId)) ??
    candidates[0] ??
    null
  );
}

/**
 * The first reason that applies, in a fixed order: the delivery is found,
 * then the transmission it names, then whether FAILURE was the point, then
 * each signed field from the outside in, and only then the body and the
 * signature itself. A later check is only meaningful once every earlier one
 * passed: a body cannot be judged against a delivery the call does not name.
 *
 *   unknown-event               no delivery carries `webhook_event.id`.
 *   unknown-transmission-id     one does, but none of its forwards carried
 *                               this `transmission_id`.
 *   fault-case                  it is a `tampered-body` or
 *                               `invalid-signature` Test Lab case, built to
 *                               fail: FAILURE is the correct answer.
 *   cert-scheme-mismatch        `cert_url` or `auth_algo` is not what the
 *                               delivery was sent with.
 *   transmission-time-mismatch  `transmission_time` is not either.
 *   webhook-id-mismatch         certificate scheme only: `webhook_id` is not
 *                               the endpoint id the delivery was signed for.
 *                               The HMAC scheme does not sign it.
 *   body-modified               `webhook_event` re-serialized is not the
 *                               delivered body, by CRC32, the checksum the
 *                               certificate scheme signs.
 *   signature-mismatch          everything above matches, so it is
 *                               `transmission_sig` that was altered.
 */
export function diagnoseVerificationFailure(
  request: VerifyPostback,
  delivery: DiagnosableDelivery | null,
): VerificationFailureReason {
  if (!delivery) return "unknown-event";
  if (!carried(delivery, request.transmissionId)) {
    return "unknown-transmission-id";
  }
  if (
    delivery.faultCase === "tampered-body" ||
    delivery.faultCase === "invalid-signature"
  ) {
    return "fault-case";
  }
  const headers = delivery.headers;
  if (
    request.certUrl !== (headers["paypal-cert-url"] ?? "") ||
    request.authAlgo !== (headers["paypal-auth-algo"] ?? "")
  ) {
    return "cert-scheme-mismatch";
  }
  if (
    request.transmissionTime !== (headers["paypal-transmission-time"] ?? "")
  ) {
    return "transmission-time-mismatch";
  }
  const signedFor =
    delivery.verificationWebhookId ?? headers["x-paypal-emulator-webhook-id"];
  if (
    isEmulatorCertUrl(request.certUrl) &&
    request.authAlgo === PAYPAL_AUTH_ALGO &&
    signedFor !== undefined &&
    request.webhookId !== signedFor
  ) {
    return "webhook-id-mismatch";
  }
  // `?? ""`: JSON.stringify answers undefined for an absent event, which is
  // a body that cannot be the delivered one either.
  if (
    crc32(JSON.stringify(request.webhookEvent) ?? "") !==
    crc32(delivery.rawBody)
  ) {
    return "body-modified";
  }
  return "signature-mismatch";
}
