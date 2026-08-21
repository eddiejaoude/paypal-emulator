"use server";

/**
 * Order lifecycle Server Actions — capture, refund, authorize, and void
 * straight from the Orders page.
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
  setTransactionStatus,
  setTransactionRefund,
  getTransactionById,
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
import { WEBHOOK_EVENTS } from "@/types";
import type { OrderStatus } from "@/types";

export interface OrderActionResult {
  success: boolean;
  error?: string;
}

async function run(
  orderId: string,
  call: (token: string) => Promise<unknown>,
  onlineMirrorStatus: OrderStatus | null,
): Promise<OrderActionResult> {
  try {
    const token = await getPayPalToken();
    await call(token);

    // Offline the emulator already updated the row; online mirror it so the
    // table reflects the action without waiting for a webhook or sync.
    if (onlineMirrorStatus && !(await isOffline())) {
      await setTransactionStatus(orderId, onlineMirrorStatus);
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
  try {
    const order = await getTransactionById(orderId);
    if (!order) return { success: false, error: "Order not found" };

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
      await setTransactionRefund(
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
  try {
    const order = await getTransactionById(orderId);
    if (!order) return { success: false, error: "Order not found" };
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
      await setTransactionStatus(orderId, "COMPLETED");
      await emitWebhook(WEBHOOK_EVENTS.CAPTURE_COMPLETED, resource);
    } else {
      await setTransactionStatus(orderId, "DECLINED");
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
