/**
 * The capture and the authorization a stored order projects.
 *
 * Both Orders v2 (which returns them inside the order) and Payments v2
 * (which returns them on their own) answer from the same stored row, so the
 * status derivation and the wire object live here — one definition, and no
 * import between the two API modules.
 */

import { createHash } from "node:crypto";
import {
  authorizationIdFor,
  buildAuthorization,
  buildCapture,
  captureIdFor,
  payeeOf,
  type AuthorizationStatus,
  type CaptureStatus,
  type CaptureView,
} from "@/lib/emulator/wire";
import { captureHasShipment } from "@/lib/tracking-store";
import {
  getPaymentSource,
  processorResponseFor,
} from "@/lib/emulator/payment-source";
import { getPurchaseUnit } from "@/lib/emulator/purchase-unit";
import {
  getAuthorizationLedger,
  partiallyCaptured,
} from "@/lib/emulator/authorization-captures";
import type { Order } from "@/types";
import { nowIso } from "@/lib/now";

/**
 * Whether this order's authorization was DENIED in its create call: a card
 * AUTHORIZE order whose card carried a rejection trigger. PayPal Emulator's payment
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
 * One capture of an order, as every read, refund and webhook of it sees it.
 * `finalCapture` and `createTime` are the capture's own; an order with one
 * capture projected from its row has them from the row (see `capturesOf`).
 */
export interface OrderCapture {
  id: string;
  status: CaptureStatus;
  amount: number;
  refundedAmount: number;
  finalCapture: boolean;
  createTime: string;
}

/**
 * Every capture of this order, oldest first: the authorization's own
 * captures when it recorded them (lib/emulator/authorization-captures.ts),
 * otherwise the one capture the row describes, CAP-X for the whole amount,
 * or none when nothing was captured.
 *
 * A ledger capture's status is its own: DECLINED when the processor refused
 * it, otherwise what its refunds have left of it.
 */
export function capturesOf(order: Order): OrderCapture[] {
  const ledger = getAuthorizationLedger(order.id);
  if (ledger && ledger.captures.length > 0 && !authorizationDenied(order)) {
    return ledger.captures.map((capture) => ({
      id: capture.id,
      status: capture.declined
        ? "DECLINED"
        : capture.refundedAmount <= 0
          ? "COMPLETED"
          : capture.refundedAmount >= capture.amount - 0.001
            ? "REFUNDED"
            : "PARTIALLY_REFUNDED",
      amount: capture.amount,
      refundedAmount: capture.refundedAmount,
      finalCapture: capture.finalCapture,
      createTime: capture.createTime,
    }));
  }
  const status = captureStatusFor(order);
  return status
    ? [
        {
          id: captureIdFor(order.id),
          status,
          amount: order.amount,
          refundedAmount: order.refundedAmount ?? 0,
          finalCapture: true,
          createTime: order.createdAt,
        },
      ]
    : [];
}

/**
 * The account this order's money went to: the purchase unit's `payee`, as
 * the order reports it, which a capture read and a refund read repeat.
 */
export function payeeFor(order: Order): Record<string, unknown> {
  return payeeOf(getPurchaseUnit(order.id).payee);
}

/**
 * The card network's reference for a charge: fifteen digits, the shape
 * sandbox sends for a Visa (#693, measured 2026-10-02; the value itself is
 * the network's and never the same twice). Derived from the capture id so
 * every response that carries the capture carries the same reference.
 */
function networkTransactionIdFor(captureId: string): string {
  // Twelve hex digits stay under 2^48, inside both a safe integer and
  // fifteen decimal digits.
  const digest = createHash("sha256").update(captureId).digest("hex");
  return String(parseInt(digest.slice(0, 12), 16)).padStart(15, "0");
}

/**
 * One capture of the order, as every response that carries one shapes it,
 * in the document `view` names (wire.ts, CaptureView): inside the order, on
 * its own with `supplementary_data` and `payee`, or as an authorization's
 * capture answers. `capture` names which of the order's captures, its id,
 * amount, `final_capture` and create time; left out, it is the one capture
 * the row describes, CAP-X for the order's whole amount.
 *
 * Async because the capture's `seller_protection` depends on whether the
 * shipment was ever tracked: PayPal's Item Not Received cover needs proof of
 * shipment or delivery, so a wallet capture with a live tracker is ELIGIBLE
 * and one without is PARTIALLY_ELIGIBLE. Reading that here rather than
 * taking it as an argument is what keeps the capture inside an order, the
 * capture on its own, and the capture in a track response from ever
 * disagreeing.
 *
 * A card capture also carries the processor's verdict
 * (processorResponseFor in lib/emulator/payment-source.ts), which follows
 * `status`, and while it is COMPLETED the network's reference for it; seller
 * protection does not cover it at all. Read from the same place for the
 * same reason: the create response and a later
 * `GET /v2/payments/captures/{id}` must agree. An authorization's capture
 * leaves out an approval, which belongs to the authorization (CaptureView).
 *
 * A capture of an AUTHORIZE order names its authorization, which its `up`
 * link then points at in every view (CaptureInput.authorizationId).
 */
export async function captureFor(
  order: Order,
  status: CaptureStatus,
  view: CaptureView,
  capture?: Pick<OrderCapture, "id" | "amount" | "finalCapture" | "createTime">,
): Promise<Record<string, unknown>> {
  const captureId = capture?.id ?? captureIdFor(order.id);
  const card = getPaymentSource(order.id)?.card;
  const declined = status === "DECLINED";
  const verdict =
    card && (declined || view !== "authorization")
      ? processorResponseFor(card, declined)
      : undefined;
  return buildCapture({
    captureId,
    orderId: order.id,
    ...(order.intent === "AUTHORIZE"
      ? { authorizationId: authorizationIdFor(order.id) }
      : {}),
    status,
    amount: capture?.amount ?? order.amount,
    currency: order.currency,
    ...(capture ? { finalCapture: capture.finalCapture } : {}),
    view,
    ...(view === "payments" ? { payee: payeeFor(order) } : {}),
    hasShipment: await captureHasShipment(captureId),
    // The emulator's only PENDING capture is the simulated eCheck.
    ...(status === "PENDING" ? { statusReason: "ECHECK" } : {}),
    ...(card
      ? {
          fundedByCard: true,
          ...(verdict ? { processorResponse: verdict } : {}),
          // Sandbox drops the reference once the capture is refunded
          // (measured on REFUNDED; PARTIALLY_REFUNDED is unmeasured and
          // follows it, since the refund is what removes it).
          ...(status === "COMPLETED"
            ? {
                networkTransactionReference: {
                  id: networkTransactionIdFor(captureId),
                  network: card.brand,
                },
              }
            : {}),
        }
      : {}),
    createTime: capture?.createTime ?? order.createdAt,
    updateTime: nowIso(),
  });
}

/**
 * The status this order's authorization reads, or null when it has none.
 * Only an AUTHORIZE-intent order does: open while the order is AUTHORIZED,
 * PARTIALLY_CAPTURED while a capture against it left it open for more,
 * VOIDED once released (after a partial capture too), CAPTURED once a final
 * capture or the authorized amount closed it, and DENIED when the card was
 * refused in the create call.
 */
export function authorizationStatusFor(
  order: Order,
): AuthorizationStatus | null {
  if (order.intent !== "AUTHORIZE") return null;
  if (authorizationDenied(order)) return "DENIED";
  const ledger = getAuthorizationLedger(order.id);
  if (ledger?.voided) return "VOIDED";
  if (partiallyCaptured(ledger)) return "PARTIALLY_CAPTURED";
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
 * The order's authorization, as every API response that carries one shapes
 * it. A DENIED one carries the processor's verdict, read from the card the
 * same way `captureFor` reads it, so the create response and a later
 * `GET /v2/payments/authorizations/{id}` agree on why.
 */
export function authorizationFor(
  order: Order,
  status: AuthorizationStatus,
): Record<string, unknown> {
  const card = getPaymentSource(order.id)?.card;
  const verdict =
    status === "DENIED" && card ? processorResponseFor(card, true) : undefined;
  return buildAuthorization({
    authorizationId: authorizationIdFor(order.id),
    orderId: order.id,
    status,
    view: "api",
    amount: order.amount,
    currency: order.currency,
    ...(verdict ? { processorResponse: verdict } : {}),
    createTime: order.createdAt,
    updateTime: nowIso(),
  });
}
