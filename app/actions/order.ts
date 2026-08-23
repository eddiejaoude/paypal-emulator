"use server";

/**
 * Order lifecycle Server Actions — capture, refund, authorize, and void
 * straight from the Payments page.
 *
 * All of them go through the same API client the sync and Sandbox flows use,
 * so offline they drive the emulator (which updates the row and fires the
 * matching webhook) and online they call real PayPal. Online, the local row
 * is mirrored immediately afterwards — the real webhook (if the tunnel is
 * up) applies the same status again harmlessly.
 */

import { revalidatePath } from "next/cache";
import { isOffline } from "@/lib/env";
import {
  setPaymentStatus,
  setPaymentRefund,
  getPaymentById,
} from "@/lib/sync-store";
import {
  getPayPalToken,
  capturePayPalOrder,
  refundCaptureById,
  authorizePayPalOrder,
  captureAuthorizationById,
  voidAuthorizationById,
} from "@/lib/paypal-api";
import {
  captureIdFor,
  authorizationIdFor,
  emitWebhook,
} from "@/lib/emulator/events";
import { WEBHOOK_EVENTS, isOrder } from "@/types";
import type { Order, PaymentStatus } from "@/types";

export interface OrderActionResult {
  success: boolean;
  error?: string;
}

/**
 * Every action in this file drives the Orders v2 / Payments v2 lifecycle, so
 * it must be handed an Orders v2 order. A Transaction Search reporting row is
 * refused HERE, server-side — the UI also hides the buttons, but hiding is
 * not enforcement. A reporting row's id is PayPal's transaction_id, which is
 * not guaranteed to identify a capture (Transaction Search reports many event
 * types), so calling capture/refund/authorization endpoints with it would
 * target the wrong resource.
 */
async function requireOrder(
  id: string,
): Promise<{ order: Order; error?: never } | { order?: never; error: string }> {
  const payment = await getPaymentById(id);
  if (!payment) return { error: `Payment ${id} not found` };
  if (!isOrder(payment)) {
    return {
      error:
        `${id} is a Transaction Search reporting row, not an Orders v2 order. ` +
        `Its id is a transaction_id — not necessarily a capture id — so Studio ` +
        `won't call order or capture endpoints with it. Manage the underlying ` +
        `payment from your PayPal account.`,
    };
  }
  return { order: payment };
}

async function run(
  orderId: string,
  call: (token: string) => Promise<unknown>,
  onlineMirrorStatus: PaymentStatus | null,
): Promise<OrderActionResult> {
  const guard = await requireOrder(orderId);
  if (guard.error !== undefined) {
    return { success: false, error: guard.error };
  }
  try {
    const token = await getPayPalToken();
    await call(token);

    // Offline the emulator already updated the row; online mirror it so the
    // table reflects the action without waiting for a webhook or sync.
    if (onlineMirrorStatus && !(await isOffline())) {
      await setPaymentStatus(orderId, onlineMirrorStatus);
    }

    revalidatePath("/dashboard", "layout");
    return { success: true };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Action failed",
    };
  }
}

/** Capture an approved CAPTURE-intent order. */
export async function captureOrderAction(
  orderId: string,
): Promise<OrderActionResult> {
  return run(orderId, (token) => capturePayPalOrder(token, orderId), null);
}

/**
 * Refund a captured payment, fully or partially. `amount` omitted refunds
 * whatever remains. Offline the emulator tracks the running total; online
 * the state is mirrored locally so the table updates immediately.
 */
export async function refundOrderAction(
  orderId: string,
  amount?: number,
): Promise<OrderActionResult> {
  const guard = await requireOrder(orderId);
  if (guard.error !== undefined) {
    return { success: false, error: guard.error };
  }
  const order = guard.order;
  try {
    const token = await getPayPalToken();
    await refundCaptureById(
      token,
      captureIdFor(orderId),
      amount != null
        ? { value: amount.toFixed(2), currencyCode: order.currency }
        : undefined,
    );

    if (!(await isOffline())) {
      const already = order.refundedAmount ?? 0;
      const refunded = Math.min(
        order.amount,
        already + (amount ?? order.amount - already),
      );
      await setPaymentRefund(
        orderId,
        refunded,
        refunded >= order.amount - 0.001 ? "REFUNDED" : "PARTIALLY_REFUNDED",
      );
    }

    revalidatePath("/dashboard", "layout");
    return { success: true };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Action failed",
    };
  }
}

/**
 * Resolve a PENDING_SETTLEMENT (eCheck) capture — offline time travel
 * standing in for the days a real eCheck takes to clear. "complete" fires
 * PAYMENT.CAPTURE.COMPLETED (fulfil now); "deny" fires
 * PAYMENT.CAPTURE.DENIED (the money never arrived).
 */
export async function settleCaptureAction(
  orderId: string,
  outcome: "complete" | "deny",
): Promise<OrderActionResult> {
  if (!(await isOffline())) {
    return {
      success: false,
      error:
        "Settlement time-travel is offline-only — real eChecks settle on PayPal's clock.",
    };
  }
  const guard = await requireOrder(orderId);
  if (guard.error !== undefined) {
    return { success: false, error: guard.error };
  }
  const order = guard.order;
  try {
    if (order.status !== "PENDING_SETTLEMENT") {
      return {
        success: false,
        error: `Nothing to settle — status is ${order.status}`,
      };
    }

    const resource = {
      id: order.id,
      type: "order" as const,
      amount: order.amount,
      currency: order.currency,
      customer: order.customer,
      captureId: captureIdFor(order.id),
    };
    if (outcome === "complete") {
      await setPaymentStatus(orderId, "COMPLETED");
      await emitWebhook(WEBHOOK_EVENTS.CAPTURE_COMPLETED, resource);
    } else {
      await setPaymentStatus(orderId, "DECLINED");
      await emitWebhook(WEBHOOK_EVENTS.CAPTURE_DENIED, resource);
    }

    revalidatePath("/dashboard", "layout");
    return { success: true };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Action failed",
    };
  }
}

/** Authorize an approved AUTHORIZE-intent order (reserve funds). */
export async function authorizeOrderAction(
  orderId: string,
): Promise<OrderActionResult> {
  return run(orderId, (token) => authorizePayPalOrder(token, orderId), null);
}

/** Capture a reserved authorization (move the funds). */
export async function captureAuthorizationAction(
  orderId: string,
): Promise<OrderActionResult> {
  return run(
    orderId,
    (token) => captureAuthorizationById(token, authorizationIdFor(orderId)),
    null,
  );
}

/** Void a reserved authorization (release the funds). Terminal. */
export async function voidAuthorizationAction(
  orderId: string,
): Promise<OrderActionResult> {
  return run(
    orderId,
    (token) => voidAuthorizationById(token, authorizationIdFor(orderId)),
    null,
  );
}
