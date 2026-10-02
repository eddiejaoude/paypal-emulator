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
  type AuthorizationStatus,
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
 * Whether this order's authorization was DENIED in its create call: a card
 * AUTHORIZE order whose card carried a rejection trigger. Studio's payment
 * row has one DECLINED status for every refusal, and an AUTHORIZE order also
 * reaches it when the CAPTURE of its authorization is declined (the magic
 * amount in lib/emulator/handlers/payments.ts). The rejection trigger is what
 * tells the two apart: a denied authorization can never be captured, so an
 * order carrying one never reached that capture.
 *
 * That holds only for a card authorized in the create call. A 3D Secure
 * step-up card is authorized by `/authorize` after the challenge, and that
 * route does not read the rejection trigger (#775), so its authorization is
 * CREATED and a declined capture of it must not read back as a denial.
 * `threeDSecure.challenge` stays set once the challenge is completed, so it
 * marks exactly the cards the create call never charged.
 */
export function authorizationDenied(order: Order): boolean {
  const card = getPaymentSource(order.id)?.card;
  return (
    order.intent === "AUTHORIZE" &&
    order.status === "DECLINED" &&
    card?.rejection !== undefined &&
    card.threeDSecure?.challenge !== true
  );
}

/**
 * The status the capture of this order reads, or null when nothing was
 * captured yet.
 *
 * A refund never removes the capture — it moves the CAPTURE's status, which
 * is why a refunded order still reads COMPLETED on the wire with a REFUNDED
 * capture attached. A denied authorization has no capture at all.
 * https://developer.paypal.com/docs/api/payments/v2/#definition-capture_status
 */
export function captureStatusFor(order: Order): CaptureStatus | null {
  if (authorizationDenied(order)) return null;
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
 * VOIDED once released, CAPTURED after the authorization was captured, and
 * DENIED when the card was refused in the create call.
 */
export function authorizationStatusFor(
  order: Order,
): AuthorizationStatus | null {
  if (order.intent !== "AUTHORIZE") return null;
  if (authorizationDenied(order)) return "DENIED";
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

/**
 * The order's authorization, as every response that carries one shapes it.
 * A DENIED one carries the processor's verdict, read from the card the same
 * way `captureFor` reads it, so the create response and a later
 * `GET /v2/payments/authorizations/{id}` agree on why.
 */
export function authorizationFor(
  order: Order,
  status: AuthorizationStatus,
): Record<string, unknown> {
  const rejection = getPaymentSource(order.id)?.card?.rejection;
  return buildAuthorization({
    authorizationId: authorizationIdFor(order.id),
    orderId: order.id,
    status,
    amount: order.amount,
    currency: order.currency,
    ...(status === "DENIED" && rejection
      ? { processorResponse: processorResponseFor(rejection) }
      : {}),
    createTime: order.createdAt,
    updateTime: nowIso(),
  });
}
