"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import {
  approvalUrl,
  captureOrder,
  createOrder,
  isValidOrderId,
  isValidRequestId,
} from "@/lib/paypal";
import { PRODUCT } from "@/lib/product";

const CHECKOUT_COOKIE = "cedar_checkout_order";

export type CheckoutActionState = {
  message: string | null;
  requestId: string;
};

export async function beginCheckout(
  previousState: CheckoutActionState,
): Promise<CheckoutActionState> {
  const requestId = isValidRequestId(previousState.requestId)
    ? previousState.requestId
    : crypto.randomUUID();
  const order = await createOrder({
    amountMinor: PRODUCT.amountMinor,
    currency: PRODUCT.currency,
    requestId,
  });
  if (!order.ok) return { message: order.message, requestId };

  const approval = approvalUrl(order.value);
  if (!approval.ok) return { message: approval.message, requestId };

  const cookieStore = await cookies();
  cookieStore.set(CHECKOUT_COOKIE, order.value.id, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 30 * 60,
    priority: "high",
  });

  redirect(approval.value);
}

export async function captureCheckout(
  previousState: CheckoutActionState,
  formData: FormData,
): Promise<CheckoutActionState> {
  const requestId = isValidRequestId(previousState.requestId)
    ? previousState.requestId
    : crypto.randomUUID();
  const submittedOrderId = formData.get("orderId");
  if (
    typeof submittedOrderId !== "string" ||
    !isValidOrderId(submittedOrderId)
  ) {
    return {
      message: "The checkout reference is not valid. Start again.",
      requestId,
    };
  }

  const cookieStore = await cookies();
  const expectedOrderId = cookieStore.get(CHECKOUT_COOKIE)?.value;
  if (expectedOrderId !== submittedOrderId) {
    return {
      message:
        "This checkout does not belong to the current browser session. Start again.",
      requestId,
    };
  }

  const capture = await captureOrder(submittedOrderId, requestId);
  if (!capture.ok) return { message: capture.message, requestId };

  redirect(`/checkout/success?token=${encodeURIComponent(capture.value.id)}`);
}

export async function checkoutBelongsToSession(
  orderId: string,
): Promise<boolean> {
  if (!isValidOrderId(orderId)) return false;
  const cookieStore = await cookies();
  return cookieStore.get(CHECKOUT_COOKIE)?.value === orderId;
}
