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
  type CaptureStatus,
} from "@/lib/emulator/wire";
import { captureHasShipment } from "@/lib/tracking-store";
import {
  getPaymentSource,
  processorResponseFor,
} from "@/lib/emulator/payment-source";
import type { Order } from "@/types";
import { nowIso } from "@/lib/now";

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

/**
 * The order's capture, as every response that carries one shapes it.
 *
 * Async because the capture's `seller_protection` depends on whether the
 * shipment was ever tracked: PayPal's Item Not Received cover needs proof of
 * shipment or delivery, so a capture with a live tracker is ELIGIBLE and one
 * without is PARTIALLY_ELIGIBLE. Reading that here rather than taking it as
 * an argument is what keeps the capture inside an order, the capture on its
 * own, and the capture in a track response from ever disagreeing.
 *
 * A card capture also carries the processor's verdict — the `response_code`
 * that says WHY it was refused (lib/emulator/payment-source.ts). Read from
 * the same place for the same reason: the decline reason in the create
 * response and in a later `GET /v2/payments/captures/{id}` must agree.
 */
export async function captureFor(
  order: Order,
  status: CaptureStatus,
): Promise<Record<string, unknown>> {
  const captureId = captureIdFor(order.id);
  const rejection = getPaymentSource(order.id)?.card?.rejection;
  return buildCapture({
    captureId,
    orderId: order.id,
    status,
    amount: order.amount,
    currency: order.currency,
    hasShipment: await captureHasShipment(captureId),
    // The emulator's only PENDING capture is the simulated eCheck.
    ...(status === "PENDING" ? { statusReason: "ECHECK" } : {}),
    ...(status === "DECLINED" && rejection
      ? { processorResponse: processorResponseFor(rejection) }
      : {}),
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
