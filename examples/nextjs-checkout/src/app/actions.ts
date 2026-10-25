"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import {
  CHECKOUT_SESSION_MAX_AGE_SECONDS,
  checkoutSessionCookie,
  checkoutSessionTarget,
} from "@/lib/checkout-session";
import {
  approvalUrl,
  captureOrder,
  type CheckoutTarget,
  createOrder,
  DEFAULT_CHECKOUT_TARGET,
  isValidOrderId,
  isValidRequestId,
  parseCheckoutTarget,
} from "@/lib/paypal";
import { PRODUCT } from "@/lib/product";

const CHECKOUT_COOKIE = "cedar_checkout_order";
const TARGET_COOKIE = "cedar_checkout_target";

export type CheckoutActionState = {
  message: string | null;
  requestId: string;
};

/**
 * The selected target is browser state: a session cookie, so a new browser
 * starts on PayPal Emulator and nothing about the choice outlives the window. The
 * webhook route never reads it, because a delivery carries its own evidence.
 */
export async function selectedCheckoutTarget(): Promise<CheckoutTarget> {
  const cookieStore = await cookies();
  return (
    parseCheckoutTarget(cookieStore.get(TARGET_COOKIE)?.value) ??
    DEFAULT_CHECKOUT_TARGET
  );
}

export async function selectCheckoutTarget(formData: FormData): Promise<void> {
  const target = parseCheckoutTarget(formData.get("target"));
  // A submission naming anything else leaves the current target alone: the
  // form offers two values, and a third is not a target this demo has.
  if (!target) return;

  const cookieStore = await cookies();
  cookieStore.set(TARGET_COOKIE, target, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    priority: "high",
  });
}

export async function beginCheckout(
  previousState: CheckoutActionState,
): Promise<CheckoutActionState> {
  const requestId = isValidRequestId(previousState.requestId)
    ? previousState.requestId
    : crypto.randomUUID();
  const target = await selectedCheckoutTarget();
  const order = await createOrder({
    amountMinor: PRODUCT.amountMinor,
    currency: PRODUCT.currency,
    requestId,
    target,
  });
  if (!order.ok) return { message: order.message, requestId };

  const approval = approvalUrl(order.value, target);
  if (!approval.ok) return { message: approval.message, requestId };

  const cookieStore = await cookies();
  cookieStore.set(
    CHECKOUT_COOKIE,
    checkoutSessionCookie(order.value.id, target),
    {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: CHECKOUT_SESSION_MAX_AGE_SECONDS,
      priority: "high",
    },
  );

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

  const target = await checkoutOrderTarget(submittedOrderId);
  if (!target) {
    return {
      message:
        "This checkout does not belong to the current browser session. Start again.",
      requestId,
    };
  }

  const capture = await captureOrder(submittedOrderId, requestId, target);
  if (!capture.ok) return { message: capture.message, requestId };

  redirect(`/checkout/success?token=${encodeURIComponent(capture.value.id)}`);
}

export async function checkoutOrderTarget(
  orderId: string,
): Promise<CheckoutTarget | null> {
  if (!isValidOrderId(orderId)) return null;
  const cookieStore = await cookies();
  return checkoutSessionTarget(
    cookieStore.get(CHECKOUT_COOKIE)?.value,
    orderId,
  );
}
