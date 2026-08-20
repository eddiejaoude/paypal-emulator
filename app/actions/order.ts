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
import { setTransactionStatus } from "@/lib/sync-store";
import {
  getPayPalToken,
  capturePayPalOrder,
  refundCaptureById,
  authorizePayPalOrder,
  captureAuthorizationById,
  voidAuthorizationById,
} from "@/lib/paypal-api";
import { captureIdFor, authorizationIdFor } from "@/lib/emulator/events";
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

/** Refund a completed payment by its capture id. Terminal. */
export async function refundOrderAction(
  orderId: string,
): Promise<OrderActionResult> {
  return run(
    orderId,
    (token) => refundCaptureById(token, captureIdFor(orderId)),
    "REFUNDED",
  );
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
