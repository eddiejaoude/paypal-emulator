/**
 * The capture and the authorization a stored order projects.
 *
 * Both Orders v2 (which returns them inside the order) and Payments v2
 * (which returns them on their own) answer from the same stored row, so the
 * status derivation and the wire object live here — one definition, and no
 * import between the two API modules.
 */

import {
  authorizationIdFor,
  buildAuthorization,
  buildCapture,
  captureIdFor,
  nowIso,
  type CaptureStatus,
} from "@/lib/emulator/wire";
import type { Order } from "@/types";

/**
 * The status the capture of this order reads, or null when nothing was
 * captured yet.
 *
 * A refund never removes the capture — it moves the CAPTURE's status, which
 * is why a refunded order still reads COMPLETED on the wire with a REFUNDED
 * capture attached.
 * https://developer.paypal.com/docs/api/payments/v2/#definition-capture_status
 */
export function captureStatusFor(order: Order): CaptureStatus | null {
  switch (order.status) {
    case "COMPLETED":
      return "COMPLETED";
    case "PARTIALLY_REFUNDED":
      return "PARTIALLY_REFUNDED";
    case "REFUNDED":
      return "REFUNDED";
    case "PENDING_SETTLEMENT":
      return "PENDING";
    case "DECLINED":
      return "DECLINED";
    default:
      return null;
  }
}

/** The order's capture, as every response that carries one shapes it. */
export function captureFor(
  order: Order,
  status: CaptureStatus,
): Record<string, unknown> {
  return buildCapture({
    captureId: captureIdFor(order.id),
    orderId: order.id,
    status,
    amount: order.amount,
    currency: order.currency,
    // The emulator's only PENDING capture is the simulated eCheck.
    ...(status === "PENDING" ? { statusReason: "ECHECK" } : {}),
    createTime: order.createdAt,
    updateTime: nowIso(),
  });
}

/**
 * The status this order's authorization reads, or null when it has none.
 * Only an AUTHORIZE-intent order does: open while the order is AUTHORIZED,
 * VOIDED once released, CAPTURED after the authorization was captured.
 */
export function authorizationStatusFor(
  order: Order,
): "CREATED" | "VOIDED" | "CAPTURED" | null {
  if (order.intent !== "AUTHORIZE") return null;
  switch (order.status) {
    case "AUTHORIZED":
      return "CREATED";
    case "VOIDED":
      return "VOIDED";
    case "COMPLETED":
    case "PARTIALLY_REFUNDED":
    case "REFUNDED":
      return "CAPTURED";
    default:
      return null;
  }
}

/** The order's authorization, as every response that carries one shapes it. */
export function authorizationFor(
  order: Order,
  status: "CREATED" | "VOIDED" | "CAPTURED",
): Record<string, unknown> {
  return buildAuthorization({
    authorizationId: authorizationIdFor(order.id),
    orderId: order.id,
    status,
    amount: order.amount,
    currency: order.currency,
    createTime: order.createdAt,
    updateTime: nowIso(),
  });
}
