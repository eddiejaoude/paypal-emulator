import "server-only";

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { type CheckoutTarget, parseCheckoutTarget } from "@/lib/paypal";

export const CHECKOUT_SESSION_MAX_AGE_SECONDS = 30 * 60;
const CHECKOUT_SESSION_MAX_AGE_MS = CHECKOUT_SESSION_MAX_AGE_SECONDS * 1_000;
const SIGNATURE_BYTES = 32;

// The demo runs as one local process. Restarting it deliberately invalidates outstanding checkouts.
const signingKey = randomBytes(SIGNATURE_BYTES);

// The target belongs to the order, not to the browser: an order PayPal Emulator
// created can only be captured through PayPal Emulator, whichever target the shop
// page's selector shows by the time the buyer comes back.
type CheckoutSessionPayload = {
  orderId: string;
  target: CheckoutTarget;
  expiresAtMs: number;
};

function signature(payload: string): Buffer {
  return createHmac("sha256", signingKey).update(payload).digest();
}

export function checkoutSessionCookie(
  orderId: string,
  target: CheckoutTarget,
  nowMs = Date.now(),
): string {
  const payload = Buffer.from(
    JSON.stringify({
      orderId,
      target,
      expiresAtMs: nowMs + CHECKOUT_SESSION_MAX_AGE_MS,
    } satisfies CheckoutSessionPayload),
  ).toString("base64url");

  return `${payload}.${signature(payload).toString("base64url")}`;
}

/**
 * Returns the target the order was created against, or nothing when the
 * cookie is absent, tampered with, expired, or names another order.
 */
export function checkoutSessionTarget(
  value: string | undefined,
  orderId: string,
  nowMs = Date.now(),
): CheckoutTarget | null {
  if (!value) return null;

  const separator = value.indexOf(".");
  if (separator <= 0 || separator !== value.lastIndexOf(".")) return null;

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
    return null;
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as unknown;
  } catch {
    return null;
  }

  if (
    typeof decoded !== "object" ||
    decoded === null ||
    !("orderId" in decoded) ||
    !("target" in decoded) ||
    !("expiresAtMs" in decoded)
  ) {
    return null;
  }

  const target = parseCheckoutTarget(decoded.target);
  const live =
    decoded.orderId === orderId &&
    typeof decoded.expiresAtMs === "number" &&
    Number.isSafeInteger(decoded.expiresAtMs) &&
    decoded.expiresAtMs > nowMs;

  return live ? target : null;
}
