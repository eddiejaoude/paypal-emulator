"use server";

import { redirect } from "next/navigation";

import {
  activateSubscription,
  approvalUrl,
  cancelSubscription,
  captureOutstandingBalance,
  createSubscription,
  getSubscription,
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

const NOTHING_OWED = `Nothing is owed on this subscription, so PayPal had no balance to collect. It may have been paid already. ${SEE_CURRENT}`;

function captureRefusal(failure: PayPalFailure): string {
  switch (failure.issue) {
    // The balance was read a moment ago; another tab or a renewal can pay it
    // between that read and this capture.
    case "ZERO_OUTSTANDING_BALANCE":
      return NOTHING_OWED;
    case "AMOUNT_GREATER_THAN_OUTSTANDING_BALANCE":
      return `Less is owed now than a moment ago, because part of the balance has been paid. ${SEE_CURRENT}`;
    case "SUBSCRIPTION_STATUS_INVALID":
      return "PayPal does not collect a balance on a subscription that was canceled or is still waiting for approval.";
    default:
      return failure.status === 404
        ? "PayPal Emulator no longer has this subscription, so there is no balance to collect. Its data may have been reset."
        : failure.message;
  }
}

/**
 * Collect what a failed cycle left owing, then resume billing. Two calls,
 * because PayPal keeps them apart: `/capture` takes the money and leaves a
 * `SUSPENDED` subscription suspended, and only `/activate` puts it back on
 * its billing cycle. The amount is PayPal's own `outstanding_balance`, read
 * here on the server, never a value the browser sent.
 */
export async function payOutstandingBalance(
  state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const requestId = attemptId(state);
  const subscriptionId = await ownSubscriptionId(formData);
  if (!subscriptionId) return { error: NOT_OURS, requestId };

  const current = await getSubscription(subscriptionId, requestId);
  if (!current.ok) return { error: captureRefusal(current), requestId };
  const balance = current.value.outstandingBalance;
  if (!balance || !(Number(balance.value) > 0)) {
    return { error: NOTHING_OWED, requestId };
  }

  const captured = await captureOutstandingBalance({
    subscriptionId,
    amount: balance,
    requestId,
  });
  if (!captured.ok) return { error: captureRefusal(captured), requestId };

  if (current.value.status === "SUSPENDED") {
    // Its own idempotency key: a retry must not replay the capture's answer.
    const activated = await activateSubscription(
      subscriptionId,
      `${requestId.slice(0, 29)}-activate`,
    );
    if (!activated.ok) {
      return {
        error: `PayPal collected the balance but did not resume billing: ${activated.message} Check for updates, then select Resume billing to try again.`,
        requestId: crypto.randomUUID(),
      };
    }
  }
  redirect("/account?notice=paid");
}

function resumeRefusal(failure: PayPalFailure): string {
  if (failure.issue === "SUBSCRIPTION_STATUS_INVALID") {
    return `PayPal did not resume billing because the subscription is not suspended: it is already active, or it has ended. ${SEE_CURRENT}`;
  }
  return failure.status === 404
    ? "PayPal Emulator no longer has this subscription, so there is nothing to resume. Its data may have been reset."
    : failure.message;
}

/**
 * `POST /v1/billing/subscriptions/{id}/activate` on its own, for a
 * subscription that is `SUSPENDED` with nothing owed: suspended by hand, or
 * paid by a capture whose activate failed. Without it the account page would
 * have no way back to billing.
 */
export async function resumeBilling(
  state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const requestId = attemptId(state);
  const subscriptionId = await ownSubscriptionId(formData);
  if (!subscriptionId) return { error: NOT_OURS, requestId };

  const result = await activateSubscription(subscriptionId, requestId);
  if (!result.ok) return { error: resumeRefusal(result), requestId };
  redirect("/account?notice=resumed");
}
