/**
 * Subscriptions v1 — create, read, revise, and the suspend/cancel/activate
 * lifecycle. https://developer.paypal.com/docs/api/subscriptions/v1/
 *
 * v1 only, exactly like the real API: create answers APPROVAL_PENDING with
 * an approve link, and it is buyer approval (see approve.ts) that activates
 * the subscription or applies a pending plan change.
 */

import {
  getSubscriberById,
  getSubscribers,
  getSyncedPlans,
  updateSubscriberStatus,
  upsertSubscriber,
} from "@/lib/sync-store";
import { fireWebhook } from "@/lib/emulator/events";
import { rememberApprovalContext } from "@/lib/emulator/approval-context";
import { rememberPendingRevise } from "@/lib/emulator/revise-context";
import { getMockPublicUrl } from "@/lib/env";
import { SUBSCRIPTION_ACTION_ALLOWED_FROM } from "@/lib/subscription-status";
import { required, validate } from "@/lib/emulator/validate";
import {
  asObject,
  buildSubscription,
  notFound,
  nowIso,
  randomId,
  selfLink,
  unprocessable,
  type EmulatorResponse,
  type Json,
} from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";
import type { Subscriber } from "@/types";

/**
 * The stored subscriber, in Subscriptions v1's wire shape. One definition for
 * the create 201, the GET, and (via lib/emulator/events.ts) the
 * BILLING.SUBSCRIPTION.* resource.
 */
function subscriptionWire(sub: Subscriber): Record<string, unknown> {
  // The row keeps a date ("2026-04-01") or Studio's "—" for "not scheduled";
  // PayPal's next_billing_time is a timestamp, and absent when there is none.
  const nextBilling = Date.parse(sub.nextBillingDate);
  const scheduled = Number.isFinite(nextBilling)
    ? new Date(nextBilling).toISOString()
    : null;
  // Billing has not begun yet, so that scheduled date IS the subscription's
  // start_time — a create carrying a future start_time (#5) echoes it, and a
  // later GET of the same subscription reports the same value. Once billing
  // has started, start_time defaults to the create time, like PayPal's.
  const notYetBilling =
    sub.status === "APPROVAL_PENDING" || sub.status === "APPROVED";

  return buildSubscription({
    id: sub.id,
    planId: sub.planId,
    status: sub.status,
    email: sub.email,
    amount: sub.amount,
    currency: sub.currency,
    createTime: sub.createdAt,
    updateTime: nowIso(),
    ...(scheduled ? { nextBillingTime: scheduled } : {}),
    ...(scheduled && notYetBilling ? { startTime: scheduled } : {}),
  });
}

/**
 * Create returns APPROVAL_PENDING with an approve link, exactly like real
 * PayPal: a subscription only becomes ACTIVE (and only fires
 * BILLING.SUBSCRIPTION.ACTIVATED) after the buyer approves it. Offline the
 * approve link simulates the buyer — see handleApprove.
 *
 * `start_time` is honoured the way production does: a future start means the
 * buyer's approval does NOT start billing, so approval lands the
 * subscription in APPROVED and the first cycle waits for the date. That is
 * the only way APPROVED is reachable, and it is exactly how PayPal produces
 * it.
 */
export async function handleCreateSubscription(
  body: Json,
): Promise<EmulatorResponse> {
  const planId = typeof body.plan_id === "string" ? body.plan_id : "";
  const subscriberObj = asObject(body.subscriber);
  const email =
    typeof subscriberObj.email_address === "string"
      ? subscriberObj.email_address
      : "buyer@personal.example.com";

  const plans = await getSyncedPlans().catch(() => []);
  const plan = plans.find((p) => p.id === planId);
  const id = `I-${randomId(12)}`;
  // A start_time in the future is the first billing date; anything else
  // (absent, unparseable, or already past) means billing starts on approval,
  // which is the "—" the row carries until then.
  const startTime =
    typeof body.start_time === "string" ? Date.parse(body.start_time) : NaN;
  const futureStart =
    !Number.isNaN(startTime) && startTime > Date.now()
      ? new Date(startTime).toISOString().slice(0, 10)
      : null;

  const subscriber: Subscriber = {
    id,
    planId,
    planName: plan?.name ?? "Mock Plan",
    email,
    status: "APPROVAL_PENDING",
    nextBillingDate: futureStart ?? "—",
    amount: plan?.price ?? 0,
    currency: plan?.currency ?? "USD",
    createdAt: nowIso(),
  };
  await upsertSubscriber(subscriber);

  // The buyer approval page mirrors real PayPal's return_url/cancel_url
  // redirects for subscriptions too.
  rememberApprovalContext(id, body.application_context);

  fireWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_CREATED, {
    id,
    type: "subscription",
    amount: subscriber.amount,
    currency: subscriber.currency,
    customer: email,
    planId,
    planName: subscriber.planName,
    status: "APPROVAL_PENDING",
  });

  // #5's future start_time is stored as the row's next billing date, and
  // subscriptionWire reads it back as `start_time` while billing has not
  // begun — so the create response and a later GET agree.
  return { status: 201, body: subscriptionWire(subscriber) };
}

export async function handleGetSubscription(
  id: string,
): Promise<EmulatorResponse> {
  // Look the subscription up for real — returning ACTIVE for any id would
  // teach integrations that bad ids succeed, which real PayPal never does.
  const subscribers = await getSubscribers();
  const sub = subscribers.find((s) => s.id === id);
  if (!sub) return notFound(`Subscription ${id} not found`);

  return { status: 200, body: subscriptionWire(sub) };
}

/**
 * Revise a subscription onto a different plan — real PayPal's two-step flow:
 * POST /revise returns 200 with an approve link, the subscription STAYS on
 * the current plan, and only buyer approval applies the change (firing
 * BILLING.SUBSCRIPTION.UPDATED). Offline the approve link simulates the
 * buyer, exactly like create and order approval.
 */
export async function handleReviseSubscription(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const sub = await getSubscriberById(id);
  if (!sub) return notFound(`Subscription ${id} not found`);

  if (sub.status !== "ACTIVE") {
    return unprocessable(
      "SUBSCRIPTION_STATUS_INVALID",
      `Invalid subscription status for REVISE action; expected ACTIVE, current status is ${sub.status}.`,
    );
  }

  const planId = typeof body.plan_id === "string" ? body.plan_id : "";
  if (!planId) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      "plan_id is required to revise a subscription.",
    );
  }
  const plans = await getSyncedPlans().catch(() => []);
  const plan = plans.find((p) => p.id === planId);
  if (!plan) {
    return unprocessable(
      "INVALID_PARAMETER_VALUE",
      `Plan ${planId} does not exist.`,
    );
  }

  rememberPendingRevise(id, {
    planId: plan.id,
    planName: plan.name,
    price: plan.price,
    currency: plan.currency,
  });
  rememberApprovalContext(id, body.application_context);

  const base = getMockPublicUrl();
  return {
    status: 200,
    body: {
      plan_id: plan.id,
      plan_overridden: false,
      links: [
        selfLink(`${base}/v1/billing/subscriptions/${id}`),
        selfLink(`${base}/approve?token=${id}`, "approve", "GET"),
      ],
    },
  };
}

/**
 * Suspend / cancel / activate — the real Subscriptions v1 lifecycle
 * endpoints, with real PayPal's guards: `reason` is required on suspend and
 * cancel (it reaches the buyer's email and the subscription's history) and
 * optional on activate, while which statuses each action accepts comes from
 * SUBSCRIPTION_ACTION_ALLOWED_FROM — the same table the Subscriptions page
 * builds its buttons from, so the UI can never offer an action the emulator
 * (or PayPal) will refuse. Success is a 204 with no body, exactly like
 * production, and the matching BILLING.SUBSCRIPTION.* webhook fires.
 */
export async function handleSubscriptionAction(
  id: string,
  action: "suspend" | "cancel" | "activate",
  body: Json,
): Promise<EmulatorResponse> {
  if (action !== "activate") {
    const invalid = validate([
      required(
        "/reason",
        body.reason,
        `The reason for ${action === "suspend" ? "suspending" : "cancelling"} the subscription.`,
      ),
    ]);
    if (invalid) return invalid;
  }

  const subscribers = await getSubscribers();
  const sub = subscribers.find((s) => s.id === id);
  if (!sub) return notFound(`Subscription ${id} not found`);

  const allowedFrom = SUBSCRIPTION_ACTION_ALLOWED_FROM[action];
  if (!(allowedFrom as readonly string[]).includes(sub.status)) {
    return unprocessable(
      "SUBSCRIPTION_STATUS_INVALID",
      `Invalid subscription status for ${action.toUpperCase()} action; ` +
        `expected ${allowedFrom.join(" or ")}, current status is ${sub.status}.`,
    );
  }

  const nextStatus =
    action === "suspend"
      ? ("SUSPENDED" as const)
      : action === "cancel"
        ? ("CANCELLED" as const)
        : ("ACTIVE" as const);
  await updateSubscriberStatus(id, nextStatus);

  const eventType =
    action === "suspend"
      ? WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED
      : action === "cancel"
        ? WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED
        : WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED;
  fireWebhook(eventType, {
    id: sub.id,
    type: "subscription",
    amount: sub.amount,
    currency: sub.currency,
    customer: sub.email,
    planId: sub.planId,
    planName: sub.planName,
    status: nextStatus,
  });

  // Real PayPal returns 204 No Content for all three lifecycle actions.
  return { status: 204, body: null };
}
