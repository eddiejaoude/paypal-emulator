"use server";

import { redirect } from "next/navigation";

import {
  approvalUrl,
  cancelSubscription,
  captureOutstandingBalance,
  createSubscription,
  isValidPayPalId,
  isValidRequestId,
  type PayPalFailure,
} from "@/lib/paypal";
import { loadConfiguredPlan } from "@/lib/plan";
import { loadStore, recordNewSubscription } from "@/lib/store";

/**
 * A form's state between submissions. `requestId` is sent as
 * `PayPal-Request-Id`: a retry of a failed attempt reuses it, so a create,
 * cancel or capture PayPal did accept is never repeated. A success redirects,
 * and the page it lands on renders a fresh form with a fresh id.
 */
export type ActionState = {
  error: string | null;
  requestId: string;
};

function attemptId(state: ActionState): string {
  return isValidRequestId(state.requestId)
    ? state.requestId
    : crypto.randomUUID();
}

export async function subscribe(state: ActionState): Promise<ActionState> {
  const requestId = attemptId(state);
  const plan = await loadConfiguredPlan(requestId);
  if (!plan.ok) return { error: plan.message, requestId };

  const created = await createSubscription({
    planId: plan.value.id,
    requestId,
  });
  if (!created.ok) return { error: created.message, requestId };

  const approval = approvalUrl(created.value);
  if (!approval.ok) return { error: approval.message, requestId };

  await recordNewSubscription({ id: created.value.id, planId: plan.value.id });
  redirect(approval.value);
}

/**
 * The subscription a form names, if this app created it. A form field is
 * input like any other, and this app only acts on its own subscriptions.
 */
async function ownSubscriptionId(formData: FormData): Promise<string | null> {
  const value = formData.get("subscriptionId");
  if (typeof value !== "string" || !isValidPayPalId(value)) return null;
  const store = await loadStore();
  return store.subscriptions[value] ? value : null;
}

const NOT_OURS =
  "This form does not name a subscription this app created. Reload the account page and try again.";

/**
 * A failed action leaves the page as it was, so the error stays beside the
 * button that caused it; the page may be out of date, which is often why the
 * call failed, so the copy says how to see the current state.
 */
const SEE_CURRENT = "Check for updates to see its current state.";

function cancelRefusal(failure: PayPalFailure): string {
  if (failure.issue === "SUBSCRIPTION_STATUS_INVALID") {
    return `PayPal refused to cancel this subscription because it has already ended: it was canceled or it expired. ${SEE_CURRENT}`;
  }
  if (failure.status === 404) {
    return "PayPal Emulator no longer has this subscription, so there is nothing to cancel. Its data may have been reset.";
  }
  return failure.message;
}

export async function cancelCurrentSubscription(
  state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const requestId = attemptId(state);
  const subscriptionId = await ownSubscriptionId(formData);
  if (!subscriptionId) return { error: NOT_OURS, requestId };

  const result = await cancelSubscription(subscriptionId, requestId);
  if (!result.ok) return { error: cancelRefusal(result), requestId };
  redirect("/account?notice=canceled");
}

function captureRefusal(failure: PayPalFailure): string {
  switch (failure.issue) {
    case "ZERO_OUTSTANDING_BALANCE":
      return `Nothing is owed on this subscription, so PayPal had no balance to collect. It may have been paid already. ${SEE_CURRENT}`;
    case "AMOUNT_GREATER_THAN_OUTSTANDING_BALANCE":
      return `Less is owed now than this page showed, because part of the balance has been paid. ${SEE_CURRENT}`;
    case "SUBSCRIPTION_STATUS_INVALID":
      return "PayPal does not collect a balance on a subscription that was canceled or is still waiting for approval.";
    case "CURRENCY_MISMATCH":
      return `The balance is in a different currency from the one this page sent. ${SEE_CURRENT}`;
    default:
      return failure.status === 404
        ? "PayPal Emulator no longer has this subscription, so there is no balance to collect. Its data may have been reset."
        : failure.message;
  }
}

export async function payOutstandingBalance(
  state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const requestId = attemptId(state);
  const subscriptionId = await ownSubscriptionId(formData);
  if (!subscriptionId) return { error: NOT_OURS, requestId };

  const currencyCode = formData.get("currencyCode");
  const value = formData.get("value");
  if (
    typeof currencyCode !== "string" ||
    !/^[A-Z]{3}$/.test(currencyCode) ||
    typeof value !== "string" ||
    !/^\d{1,10}(\.\d{1,2})?$/.test(value)
  ) {
    return {
      error:
        "The balance on this form is not an amount PayPal accepts. Reload the account page and try again.",
      requestId,
    };
  }

  const result = await captureOutstandingBalance({
    subscriptionId,
    amount: { currencyCode, value },
    requestId,
  });
  if (!result.ok) return { error: captureRefusal(result), requestId };
  redirect("/account?notice=paid");
}
