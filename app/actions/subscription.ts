"use server";

/**
 * Subscriber lifecycle Server Actions — suspend / cancel / reactivate, plus
 * offline-only time-travel (fire the next renewal, fail the next payment).
 *
 * Mode-aware:
 *   offline — drives the emulator's own lifecycle endpoints (same guards,
 *             same webhooks a developer's SDK would trigger), and time-travel
 *             simulates the events only real time produces in production.
 *   online  — calls the real Subscriptions v1 lifecycle APIs, then mirrors
 *             the new status locally (the real webhook also arrives when the
 *             tunnel is up — the update is idempotent). Time-travel is
 *             refused: PayPal bills on real time.
 *
 * Every action goes through `assertLocalRequest` before the mode check: online
 * each one changes a real sandbox subscription with the stored credentials,
 * offline it rewrites the developer's local data, so a tunnelled or
 * cross-origin caller is refused here rather than left to proxy.ts alone
 * (#525).
 */

import { isOffline } from "@/lib/env";
import {
  type ActionResult,
  assertLocalRequest,
  fail,
  failThrown,
  handlerAnswer,
  refreshDashboard,
  refuseInSnapshot,
} from "@/app/actions/result";
import {
  getSubscriberById,
  setSubscriberOutstandingBalance,
  setSubscriberTrialEnd,
  updateSubscriberStatus,
} from "@/lib/sync-store";
import { getSyncedPlans } from "@/lib/sync-store";
import {
  getPayPalToken,
  revisePayPalSubscription,
  suspendPayPalSubscription,
  cancelPayPalSubscription,
  activatePayPalSubscription,
} from "@/lib/paypal-api";
import { handleEmulatorRequest } from "@/lib/emulator/handlers";
import { emitWebhook } from "@/lib/emulator/events";
import { lastRecordedSale, nextSaleSequence } from "@/lib/emulator/sales";
import { SUBSCRIPTION_STATUSES, WEBHOOK_EVENTS } from "@/types";
import type { Subscriber, SubscriptionStatus } from "@/types";
import { nowIso } from "@/lib/now";
import { errorBodyMessage } from "@/lib/paypal-errors";
import { roundMinorUnits, type Money } from "@/lib/money";
import { nextBillingTime } from "@/lib/subscription-status";

/** Names the surface in `assertLocalRequest`'s refusal. */
const SURFACE = "subscription action";

export type SubscriberActionResult = ActionResult<{
  /**
   * The webhook this action fired, when it fired one. Pressing the button IS
   * the event, so the UI can name it instead of sending the developer to the
   * Webhooks page to find out. A sequence is reported in delivery order
   * ("A → B"), because that ordering is the thing being simulated.
   */
  firedEvent?: string;
  /** The new next-billing date (ISO yyyy-mm-dd) after time travel. */
  nextBillingDate?: string;
  /**
   * Where the event this action fired can be read. Time travel's whole
   * output is a webhook — "PAYMENT.SALE.COMPLETED sent" names it and the
   * feed is the only place its payload exists — so the confirmation offers
   * the click. The lifecycle actions deliberately carry none: they change
   * the row the developer is already looking at.
   */
  href?: string;
  /** Link text for {@link SubscriberActionResult.href}. */
  hrefLabel?: string;
}>;

/**
 * The webhook feed, as the toast link for an action whose result is an
 * event. The feed rather than one event's drawer: `emitWebhook` reports no
 * id for a recorded-but-unforwarded delivery, and a multi-event simulation
 * (failNextPayment, advanceCycles) has no single event to anchor on anyway.
 */
const FEED_LINK = {
  href: "/dashboard/webhooks",
  hrefLabel: "View the webhook feed",
} as const;

/**
 * What the reader is told when the emulator answered a lifecycle call and
 * said no without saying why: an error body carrying neither
 * `details[0].description` nor `message`, so there is nothing of PayPal's own
 * for `errorBodyMessage` to quote (#426). Worded as a refusal rather than as
 * a throw because that is what happened: the call was answered, and the
 * answer said no.
 */
const EMULATOR_REFUSED =
  "The local emulator refused that subscription action and gave no reason. " +
  "Reload the page to see the subscription's status, then try again.";

/**
 * What each lifecycle action means downstream: the status the subscriber
 * lands in, the webhook PayPal fires for it, and the `reason` sent with it
 * (required on suspend and cancel). One table, so the status mirrored in
 * online mode and the event reported to the developer can never drift apart.
 */
const LIFECYCLE: Record<
  "suspend" | "cancel" | "activate",
  { status: SubscriptionStatus; event: string; reason: string }
> = {
  suspend: {
    status: "SUSPENDED",
    event: WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED,
    reason: "Suspended from PayPal Emulator",
  },
  cancel: {
    status: "CANCELLED",
    event: WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED,
    reason: "Cancelled from PayPal Emulator",
  },
  activate: {
    status: "ACTIVE",
    event: WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
    reason: "Reactivated from PayPal Emulator",
  },
};

async function lifecycleAction(
  subscriptionId: string,
  action: "suspend" | "cancel" | "activate",
): Promise<SubscriberActionResult> {
  try {
    if (await isOffline()) {
      // Dogfood the emulator's own endpoint — same guards and webhooks a
      // developer's SDK call would hit, including the `reason` PayPal
      // requires on suspend and cancel (mirrors lib/paypal-api's defaults).
      const res = await handlerAnswer(() =>
        handleEmulatorRequest(
          "POST",
          ["v1", "billing", "subscriptions", subscriptionId, action],
          { reason: LIFECYCLE[action].reason },
        ),
      );
      if (res.status !== 204) {
        return fail(errorBodyMessage(res.body, EMULATOR_REFUSED));
      }
    } else {
      const token = await getPayPalToken();
      if (action === "suspend") {
        await suspendPayPalSubscription(token, subscriptionId);
      } else if (action === "cancel") {
        await cancelPayPalSubscription(token, subscriptionId);
      } else {
        await activatePayPalSubscription(token, subscriptionId);
      }
      // Mirror immediately — the real webhook (if the tunnel is up) applies
      // the same status again, which is harmless.
      await updateSubscriberStatus(subscriptionId, LIFECYCLE[action].status);
    }

    refreshDashboard();
    return { success: true, firedEvent: LIFECYCLE[action].event };
  } catch (err) {
    return failThrown("run that subscription action", err);
  }
}

/** {@link reviseSubscriber}'s answer: where the buyer consents, when it worked. */
export type ReviseSubscriberResult = SubscriberActionResult & {
  approveUrl?: string;
};

/**
 * Request a plan change (revise). Real semantics in both modes: the plan
 * does NOT change yet — the returned approveUrl is where the buyer consents
 * (offline: PayPal Emulator's approval page; online: real PayPal).
 */
export async function reviseSubscriber(
  subscriptionId: string,
  planId: string,
): Promise<ReviseSubscriberResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Revising a subscription");
  if (frozen) return frozen;
  try {
    if (await isOffline()) {
      const res = await handlerAnswer(() =>
        handleEmulatorRequest(
          "POST",
          ["v1", "billing", "subscriptions", subscriptionId, "revise"],
          { plan_id: planId },
        ),
      );
      if (res.status !== 200) {
        return fail(errorBodyMessage(res.body, EMULATOR_REFUSED));
      }
      refreshDashboard();
      return {
        success: true,
        approveUrl: `/approve?token=${encodeURIComponent(subscriptionId)}`,
      };
    }

    const token = await getPayPalToken();
    const { approveUrl } = await revisePayPalSubscription(
      token,
      subscriptionId,
      planId,
    );
    refreshDashboard();
    return { success: true, approveUrl: approveUrl ?? undefined };
  } catch (err) {
    return failThrown("change that subscription's plan", err);
  }
}

/**
 * Simulate the buyer approving an APPROVAL_PENDING subscription (offline
 * only) — drives the emulator's approve endpoint, which flips it to ACTIVE
 * and fires BILLING.SUBSCRIPTION.ACTIVATED, exactly like a buyer clicking
 * approve on real PayPal. Online, approval happens at PayPal itself.
 */
export async function approveSubscriber(
  subscriptionId: string,
): Promise<SubscriberActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Approving a subscription");
  if (frozen) return frozen;
  if (!(await isOffline())) {
    return fail(
      "Buyer approval happens at PayPal when PayPal Emulator is online. Open the subscription's approve link instead.",
    );
  }
  try {
    const res = await handlerAnswer(() =>
      handleEmulatorRequest(
        "GET",
        ["approve"],
        {},
        new URLSearchParams({ token: subscriptionId }),
      ),
    );
    if (res.status !== 200) {
      return fail(errorBodyMessage(res.body, EMULATOR_REFUSED));
    }
    refreshDashboard();
    return {
      success: true,
      firedEvent: WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
    };
  } catch (err) {
    return failThrown("approve that subscription", err);
  }
}

export async function suspendSubscriber(
  subscriptionId: string,
): Promise<SubscriberActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Suspending a subscription");
  if (frozen) return frozen;
  return lifecycleAction(subscriptionId, "suspend");
}

export async function cancelSubscriber(
  subscriptionId: string,
): Promise<SubscriberActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Canceling a subscription");
  if (frozen) return frozen;
  return lifecycleAction(subscriptionId, "cancel");
}

export async function reactivateSubscriber(
  subscriptionId: string,
): Promise<SubscriberActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Reactivating a subscription");
  if (frozen) return frozen;
  return lifecycleAction(subscriptionId, "activate");
}

// ─── Time-travel (offline only) ──────────────────────────────────────────────

/**
 * Time-travel guard: offline only, the subscription must exist, and its
 * status must be one the simulation makes sense from. `mismatch` names the
 * requirement in the developer's terms — "Only ACTIVE subscriptions bill" —
 * and the current status is appended, so the toast says why the button did
 * nothing.
 */
async function requireOfflineSubscriber(
  subscriptionId: string,
  allowed: readonly SubscriptionStatus[],
  mismatch: string,
): Promise<{ sub: Subscriber } | { error: string }> {
  if (!(await isOffline())) {
    return {
      error:
        "Time-travel is offline-only: real PayPal bills on real time. " +
        "Use the webhook simulator in the Test Lab against real sandbox.",
    };
  }
  const sub = await getSubscriberById(subscriptionId);
  if (!sub) return { error: `Subscription ${subscriptionId} not found` };
  if (!allowed.includes(sub.status)) {
    return { error: `${mismatch}. This one is ${sub.status}.` };
  }
  return { sub };
}

/** The billing simulations: only a subscription that bills can run them. */
const BILLS: readonly SubscriptionStatus[] = ["ACTIVE"];
const NOT_BILLING_YET = "Only ACTIVE subscriptions bill";

/**
 * The refusal for a billing simulation on a subscription whose price nothing
 * stated (#881): a charge needs an amount and a currency, and PayPal Emulator will not
 * pick either for it.
 */
const PRICE_UNKNOWN =
  "PayPal Emulator does not know this subscription's price, so it cannot simulate a charge for it. Its price is set once an event states one.";

/** Advance an ISO date by one plan billing interval (defaults to a month). */
async function advanceByPlanInterval(
  planId: string,
  fromIso: string,
): Promise<string> {
  const plans = await getSyncedPlans().catch(() => []);
  const plan = plans.find((p) => p.id === planId);
  const from = nextBillingTime(fromIso);
  const base = from === null ? new Date() : new Date(from);

  const count = plan?.intervalCount ?? 1;
  switch (plan?.interval ?? "MONTH") {
    case "DAY":
      base.setDate(base.getDate() + count);
      break;
    case "WEEK":
      base.setDate(base.getDate() + 7 * count);
      break;
    case "YEAR":
      base.setFullYear(base.getFullYear() + count);
      break;
    default:
      base.setMonth(base.getMonth() + count);
  }
  return base.toISOString().slice(0, 10);
}

/**
 * One successful billing cycle: advance the next-billing date one plan
 * interval from `fromIso` and fire PAYMENT.SALE.COMPLETED (a v1 sale
 * referencing the subscription via billing_agreement_id, exactly like
 * production — each call is its own sale with its own id, counted from the
 * sales already recorded). Returns the new next-billing date so consecutive
 * cycles chain.
 */
async function renewOnce(
  sub: Subscriber,
  price: Money,
  fromIso: string,
): Promise<string> {
  const nextBilling = await advanceByPlanInterval(sub.planId, fromIso);
  await updateSubscriberStatus(sub.id, "ACTIVE", nextBilling);

  await emitWebhook(WEBHOOK_EVENTS.SALE_COMPLETED, {
    id: sub.id,
    type: "subscription",
    ...price,
    customer: sub.email,
    planId: sub.planId,
    planName: sub.planName,
    saleSequence: await nextSaleSequence(sub.id),
  });
  return nextBilling;
}

/**
 * Simulate the subscription's next billing cycle succeeding: fires
 * PAYMENT.SALE.COMPLETED and advances the next billing date by one plan
 * interval.
 */
export async function fireRenewal(
  subscriptionId: string,
): Promise<SubscriberActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Firing a renewal");
  if (frozen) return frozen;
  const checked = await requireOfflineSubscriber(
    subscriptionId,
    BILLS,
    NOT_BILLING_YET,
  );
  if ("error" in checked) return fail(checked.error);
  const { sub } = checked;
  if (!sub.price) return fail(PRICE_UNKNOWN);

  try {
    const nextBillingDate = await renewOnce(
      sub,
      sub.price,
      sub.nextBillingDate,
    );
    refreshDashboard();
    return {
      success: true,
      firedEvent: WEBHOOK_EVENTS.SALE_COMPLETED,
      nextBillingDate,
      ...FEED_LINK,
    };
  } catch (err) {
    return failThrown("renew that subscription", err);
  }
}

/**
 * Time-travel several billing cycles at once: PAYMENT.SALE.COMPLETED fires
 * once per cycle IN ORDER — each sale with its own id, exactly the stream a
 * handler sees over months — and the next-billing date advances one plan
 * interval per cycle.
 */
export async function advanceCycles(
  subscriptionId: string,
  cycles: number,
): Promise<SubscriberActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Advancing billing cycles");
  if (frozen) return frozen;
  const checked = await requireOfflineSubscriber(
    subscriptionId,
    BILLS,
    NOT_BILLING_YET,
  );
  if ("error" in checked) return fail(checked.error);
  const { sub } = checked;
  const { price } = sub;
  if (!price) return fail(PRICE_UNKNOWN);

  if (sub.trialEndsAt) {
    return fail(
      "This subscription is still in its trial: nothing bills until it ends. Use End trial first.",
    );
  }
  const count = Math.floor(cycles);
  if (!Number.isFinite(count) || count < 1 || count > 12) {
    return fail("Cycles must be between 1 and 12.");
  }

  try {
    let from = sub.nextBillingDate;
    for (let i = 0; i < count; i++) {
      from = await renewOnce(sub, price, from);
    }
    refreshDashboard();
    // One event name for `count` deliveries — the caller knows how many
    // cycles it asked for and says so.
    return {
      success: true,
      firedEvent: WEBHOOK_EVENTS.SALE_COMPLETED,
      nextBillingDate: from,
      ...FEED_LINK,
    };
  } catch (err) {
    return failThrown("advance that subscription's billing cycles", err);
  }
}

/**
 * End the trial NOW (offline time travel): fires the first real
 * PAYMENT.SALE.COMPLETED at the plan's regular price — the trial-to-paid
 * conversion a handler must catch — clears the trial window, and advances
 * the next billing date by one plan interval.
 */
export async function endTrialNow(
  subscriptionId: string,
): Promise<SubscriberActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Ending a trial");
  if (frozen) return frozen;
  const checked = await requireOfflineSubscriber(
    subscriptionId,
    BILLS,
    NOT_BILLING_YET,
  );
  if ("error" in checked) return fail(checked.error);
  const { sub } = checked;
  if (!sub.price) return fail(PRICE_UNKNOWN);

  if (!sub.trialEndsAt) {
    return fail("This subscription is not in a trial.");
  }

  try {
    const nextBilling = await advanceByPlanInterval(sub.planId, nowIso());
    await updateSubscriberStatus(sub.id, "ACTIVE", nextBilling);
    await setSubscriberTrialEnd(sub.id, null);

    await emitWebhook(WEBHOOK_EVENTS.SALE_COMPLETED, {
      id: sub.id,
      type: "subscription",
      ...sub.price,
      customer: sub.email,
      planId: sub.planId,
      planName: sub.planName,
      saleSequence: await nextSaleSequence(sub.id),
    });

    refreshDashboard();
    return {
      success: true,
      firedEvent: WEBHOOK_EVENTS.SALE_COMPLETED,
      nextBillingDate: nextBilling,
      ...FEED_LINK,
    };
  } catch (err) {
    return failThrown("end that subscription's trial", err);
  }
}

/**
 * Simulate a billing cycle failing with PayPal exhausting its retries:
 * fires BILLING.SUBSCRIPTION.PAYMENT.FAILED and then
 * BILLING.SUBSCRIPTION.SUSPENDED — the sequence PayPal actually delivers
 * when it gives up. (A single failed payment does NOT suspend a
 * subscription; PayPal retries per the plan's payment_preferences first.)
 *
 * The cycle it could not collect becomes the subscription's OUTSTANDING
 * BALANCE, exactly as production carries it for a plan with
 * `auto_bill_outstanding`. That balance is what
 * `POST /v1/billing/subscriptions/{id}/capture` collects once the buyer
 * fixes their funding source, so dunning has both halves offline.
 */
export async function failNextPayment(
  subscriptionId: string,
): Promise<SubscriberActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Failing the next payment");
  if (frozen) return frozen;
  const checked = await requireOfflineSubscriber(
    subscriptionId,
    BILLS,
    NOT_BILLING_YET,
  );
  if ("error" in checked) return fail(checked.error);
  const { sub } = checked;
  if (!sub.price) return fail(PRICE_UNKNOWN);

  try {
    await updateSubscriberStatus(sub.id, "SUSPENDED");
    const outstanding = (sub.outstandingBalance ?? 0) + sub.price.amount;
    await setSubscriberOutstandingBalance(sub.id, outstanding);

    const resource = {
      id: sub.id,
      type: "subscription" as const,
      ...sub.price,
      customer: sub.email,
      planId: sub.planId,
      planName: sub.planName,
      status: "SUSPENDED",
      outstandingBalance: outstanding,
      overrides: sub.overrides,
    };
    await emitWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED, resource);
    await emitWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED, resource);

    refreshDashboard();
    // Both events, in the order they were delivered: the sequence IS what
    // this simulation is for, so reporting only the first would misdescribe
    // it.
    return {
      success: true,
      firedEvent: `${WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED} → ${WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED}`,
      ...FEED_LINK,
    };
  } catch (err) {
    return failThrown("fail that subscription's next payment", err);
  }
}

/**
 * Reach an APPROVED subscription's start date (offline time travel).
 *
 * A subscription created with a future `start_time` is APPROVED once the
 * buyer consents — approved, but not billing. PayPal activates it on its own
 * clock, firing BILLING.SUBSCRIPTION.ACTIVATED then; there is no API call
 * that starts it early (POST /activate un-suspends a SUSPENDED subscription,
 * which is a different thing). This button is that clock.
 */
export async function startBillingNow(
  subscriptionId: string,
): Promise<SubscriberActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Starting billing");
  if (frozen) return frozen;
  const checked = await requireOfflineSubscriber(
    subscriptionId,
    ["APPROVED"],
    "Only APPROVED subscriptions are waiting for their start date",
  );
  if ("error" in checked) return fail(checked.error);
  const { sub } = checked;

  try {
    const nextBilling = await advanceByPlanInterval(sub.planId, nowIso());
    await updateSubscriberStatus(sub.id, "ACTIVE", nextBilling);
    await emitWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED, {
      id: sub.id,
      type: "subscription",
      ...sub.price,
      customer: sub.email,
      planId: sub.planId,
      planName: sub.planName,
      status: "ACTIVE",
    });

    refreshDashboard();
    return {
      success: true,
      firedEvent: WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      nextBillingDate: nextBilling,
    };
  } catch (err) {
    return failThrown("start billing that subscription", err);
  }
}

/**
 * Run the term out (offline time travel): the plan's last billing cycle
 * completes, so the subscription EXPIRES and BILLING.SUBSCRIPTION.EXPIRED
 * fires — the event that must end access, and one production only produces
 * on calendar time. Terminal: an expired subscription cannot be reactivated,
 * which is why it is a rehearsal worth having.
 */
export async function expireSubscription(
  subscriptionId: string,
): Promise<SubscriberActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Expiring a subscription");
  if (frozen) return frozen;
  const checked = await requireOfflineSubscriber(
    subscriptionId,
    // A suspended subscription's term still runs out on PayPal's clock.
    ["ACTIVE", "SUSPENDED"],
    "Only ACTIVE or SUSPENDED subscriptions still have a term to run out",
  );
  if ("error" in checked) return fail(checked.error);
  const { sub } = checked;

  try {
    await updateSubscriberStatus(sub.id, "EXPIRED");
    await emitWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_EXPIRED, {
      id: sub.id,
      type: "subscription",
      ...sub.price,
      customer: sub.email,
      planId: sub.planId,
      planName: sub.planName,
      status: "EXPIRED",
    });

    refreshDashboard();
    return {
      success: true,
      firedEvent: WEBHOOK_EVENTS.SUBSCRIPTION_EXPIRED,
    };
  } catch (err) {
    return failThrown("expire that subscription's term", err);
  }
}

/**
 * Refund — or reverse — the subscription's most recent payment.
 *
 * Both are offline simulations, for different reasons. A refund of a
 * subscription payment is a real merchant action, but the API that performs
 * it is v1 Payments (`POST /v1/payments/sale/{sale_id}/refund`), deprecated
 * and not served by this emulator; a reversal is never a merchant action at
 * all — PayPal reverses a payment on its own, which is precisely why the
 * event is worth rehearsing. So the row's button IS the event in both cases,
 * and the events are the ones PayPal delivers: PAYMENT.SALE.REFUNDED and
 * PAYMENT.SALE.REVERSED, each carrying the v1 refund of the sale, naming it
 * in `sale_id` and nothing else — a handler has to resolve the sale, exactly
 * as in production.
 *
 * "The last payment" is the last sale the emulator recorded for this
 * subscription (lib/emulator/sales.ts): renew, then refund, and the
 * transaction list shows that cycle REFUNDED.
 */
async function reverseLastPayment(
  subscriptionId: string,
  eventType: string,
  /**
   * What the developer pressed, for the one sentence a messageless throw
   * gets. Both callers share the mechanism and not the wording: a refund is
   * a merchant action, a reversal is PayPal's own.
   */
  surface: string,
): Promise<SubscriberActionResult> {
  const checked = await requireOfflineSubscriber(
    subscriptionId,
    // Money can go back out of a subscription whatever status it is in now —
    // including one already cancelled or expired, which is when a reversal
    // most often lands.
    SUBSCRIPTION_STATUSES,
    "Only a known subscription has payments to reverse",
  );
  if ("error" in checked) return fail(checked.error);
  const { sub } = checked;

  const sale = await lastRecordedSale(sub.id);
  if (!sale) {
    return fail(
      "This subscription has no recorded payment yet. Run Renew now first, " +
        "then refund it.",
    );
  }
  if (sale.refunded >= sale.amount - 0.001) {
    return fail(`The last payment (${sale.saleId}) is already refunded.`);
  }

  try {
    // The whole remaining amount, like PayPal's own refund default.
    const refundAmount = roundMinorUnits(sale.amount - sale.refunded);
    await emitWebhook(eventType, {
      id: sub.id,
      type: "subscription",
      amount: sale.amount,
      currency: sale.currency,
      customer: sub.email,
      planId: sub.planId,
      planName: sub.planName,
      saleId: sale.saleId,
      refundAmount,
      refundedTotal: sale.amount,
    });

    refreshDashboard();
    return { success: true, firedEvent: eventType, ...FEED_LINK };
  } catch (err) {
    return failThrown(surface, err);
  }
}

/** Refund the last renewal payment: fires PAYMENT.SALE.REFUNDED. */
export async function refundLastPayment(
  subscriptionId: string,
): Promise<SubscriberActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Refunding a subscription payment");
  if (frozen) return frozen;
  return reverseLastPayment(
    subscriptionId,
    WEBHOOK_EVENTS.SALE_REFUNDED,
    "refund that subscription's last payment",
  );
}

/**
 * PayPal takes the last renewal payment back: fires PAYMENT.SALE.REVERSED,
 * the churn event no API call can produce.
 */
export async function reverseLastPaymentByPayPal(
  subscriptionId: string,
): Promise<SubscriberActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Reversing a subscription payment");
  if (frozen) return frozen;
  return reverseLastPayment(
    subscriptionId,
    WEBHOOK_EVENTS.SALE_REVERSED,
    "reverse that subscription's last payment",
  );
}
