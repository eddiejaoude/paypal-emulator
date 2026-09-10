import "server-only";

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const CHECKOUT_SESSION_MAX_AGE_SECONDS = 30 * 60;
const CHECKOUT_SESSION_MAX_AGE_MS = CHECKOUT_SESSION_MAX_AGE_SECONDS * 1_000;
const SIGNATURE_BYTES = 32;

// The demo runs as one local process. Restarting it deliberately invalidates outstanding checkouts.
const signingKey = randomBytes(SIGNATURE_BYTES);

type CheckoutSessionPayload = {
  orderId: string;
  expiresAtMs: number;
};

function signature(payload: string): Buffer {
  return createHmac("sha256", signingKey).update(payload).digest();
}

export function checkoutSessionCookie(
  orderId: string,
  nowMs = Date.now(),
): string {
  const payload = Buffer.from(
    JSON.stringify({
      orderId,
      expiresAtMs: nowMs + CHECKOUT_SESSION_MAX_AGE_MS,
    } satisfies CheckoutSessionPayload),
  ).toString("base64url");

  return `${payload}.${signature(payload).toString("base64url")}`;
}

export function checkoutSessionMatches(
  value: string | undefined,
  orderId: string,
  nowMs = Date.now(),
): boolean {
  if (!value) return false;

  const separator = value.indexOf(".");
  if (separator <= 0 || separator !== value.lastIndexOf(".")) return false;

  const payload = value.slice(0, separator);
  const receivedSignature = Buffer.from(
    value.slice(separator + 1),
    "base64url",
  );
  const expectedSignature = signature(payload);
  if (
    receivedSignature.length !== SIGNATURE_BYTES ||
    !timingSafeEqual(receivedSignature, expectedSignature)
  ) {
    return false;
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as unknown;
  } catch {
    return false;
  }

  if (
    typeof decoded !== "object" ||
    decoded === null ||
    !("orderId" in decoded) ||
    !("expiresAtMs" in decoded)
  ) {
    return false;
  }

  return (
    decoded.orderId === orderId &&
    typeof decoded.expiresAtMs === "number" &&
    Number.isSafeInteger(decoded.expiresAtMs) &&
    decoded.expiresAtMs > nowMs
  );
}
