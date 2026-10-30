/**
 * Buyer approval — the leg that happens on paypal.com in production.
 *
 * Offline there is no checkout UI, so visiting the `approve` link every
 * create response carries stands in for the buyer: an order flips to
 * APPROVED (capture works next), a subscription activates — or parks in
 * APPROVED when its start_time is still in the future — and a pending plan
 * change (revise) is applied.
 *
 * It writes to PayPal Emulator's store directly rather than calling the Orders or
 * Subscriptions handlers: approval is the buyer's action, not an API call
 * either of those modules serves.
 */

import {
  getOrderById,
  getSubscriberById,
  getSyncedPlans,
  setPaymentStatus,
  setSubscriberTrialEnd,
  updateSubscriberPlan,
  updateSubscriberStatus,
} from "@/lib/sync-store";
import { fireWebhook } from "@/lib/emulator/events";
import {
  clearPendingRevise,
  getPendingRevise,
} from "@/lib/emulator/revise-context";
import {
  completeCardChallenge,
  getPaymentSource,
} from "@/lib/emulator/payment-source";
import { orderWireStatus } from "@/lib/emulator/handlers/orders";
import { APPROVAL_NOT_FOUND_NEXT_STEP } from "@/lib/mode-copy";
import { getVaultTokenById } from "@/lib/vault-store";
import { approveSetupToken } from "@/lib/emulator/handlers/vault";
import { notFound, type EmulatorResponse } from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";
import { nextBillingTime } from "@/lib/subscription-status";
import { getApprovalContext } from "@/lib/emulator/approval-context";
import {
  approvalRedirectUrl,
  type IgnoredReturnUrl,
} from "@/lib/approval-redirect";

/**
 * Simulates the buyer approving an order. Offline there is no checkout UI, so
 * visiting the approve link (the `rel: "approve"` link on the create response)
 * flips the order to APPROVED — after which capture works, mirroring the real
 * create → approve → capture flow.
 */
export async function handleApprove(
  token: string,
  wantsHtml: boolean,
): Promise<EmulatorResponse> {
  if (!token) {
    return notFound(
      "Missing token: expected /approve?token=<order or subscription id>",
    );
  }

  // A browser opening the approve link gets the buyer approval page (with
  // real Approve/Cancel buttons); scripts and SDKs (Accept: */*) keep the
  // instant-approve behaviour below.
  if (wantsHtml) {
    return {
      status: 302,
      headers: { Location: `/approve?token=${encodeURIComponent(token)}` },
      body: null,
    };
  }

  // Payment Method Tokens v3: approving a SETUP token is the buyer
  // consenting to the instrument being saved. It vaults nothing by itself —
  // the merchant still has to exchange the approved token (handlers/vault.ts).
  const setup = await getVaultTokenById(token);
  if (setup) {
    return approveSetupToken(setup);
  }

  // Subscriptions: buyer approval activates, mirroring real PayPal's
  // APPROVAL_PENDING → (buyer approves) → ACTIVE + ACTIVATED webhook.
  if (token.startsWith("I-")) {
    const sub = await getSubscriberById(token);
    if (!sub) return notFound(`Subscription ${token} not found`);

    // A pending plan change (revise) — approval applies it.
    const revise = getPendingRevise(token);
    if (revise && sub.status === "ACTIVE") {
      await updateSubscriberPlan(token, {
        planId: revise.planId,
        planName: revise.planName,
        price: revise.price,
      });
      clearPendingRevise(token);
      fireWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED, {
        id: sub.id,
        type: "subscription",
        ...revise.price,
        customer: sub.email,
        planId: revise.planId,
        planName: revise.planName,
        status: "ACTIVE",
      });
      return {
        status: 200,
        body: {
          message: `Plan change approved: subscription ${token} is now on ${revise.planName} and BILLING.SUBSCRIPTION.UPDATED fired, exactly like production.`,
        },
      };
    }

    if (sub.status === "APPROVAL_PENDING") {
      // A future start_time (stored as the row's next billing date at create)
      // means the buyer's approval does NOT start billing: real PayPal parks
      // the subscription in APPROVED until the clock reaches the start, and
      // fires no ACTIVATED webhook until it activates. Offline, the row's
      // "Start billing" simulation stands in for that clock.
      const startsAt = nextBillingTime(sub.nextBillingDate);
      const startsLater = startsAt !== null && startsAt > Date.now();
      if (startsLater) {
        await updateSubscriberStatus(token, "APPROVED", sub.nextBillingDate);
        return {
          status: 200,
          body: {
            message: `Buyer approval simulated: subscription ${token} is APPROVED and billing starts on ${sub.nextBillingDate}. No BILLING.SUBSCRIPTION.ACTIVATED fires until PayPal activates it, exactly like production.`,
          },
        };
      }

      // Trial plans activate WITHOUT a payment: the next billing date is the
      // trial end, and the first real PAYMENT.SALE.COMPLETED only fires when
      // the trial converts (the row's "End trial" button, standing in for
      // the calendar).
      const plans = await getSyncedPlans();
      const plan = plans.find((p) => p.id === sub.planId);
      const trialDays = plan?.trial?.days;
      const nextBilling = new Date(Date.now() + (trialDays ?? 30) * 86_400_000)
        .toISOString()
        .slice(0, 10);
      await updateSubscriberStatus(token, "ACTIVE", nextBilling);
      if (trialDays != null) {
        await setSubscriberTrialEnd(token, nextBilling);
      }
      fireWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED, {
        id: sub.id,
        type: "subscription",
        ...sub.price,
        customer: sub.email,
        planId: sub.planId,
        planName: sub.planName,
        status: "ACTIVE",
      });
      return {
        status: 200,
        body: {
          message: `Buyer approval simulated: subscription ${token} is ACTIVE and BILLING.SUBSCRIPTION.ACTIVATED fired, exactly like production.`,
        },
      };
    }
    if (sub.status === "APPROVED") {
      return {
        status: 200,
        body: {
          message: `Subscription ${token} is already approved: billing starts on ${sub.nextBillingDate}.`,
        },
      };
    }
    if (sub.status === "ACTIVE") {
      return {
        status: 200,
        body: {
          message: `Subscription ${token} is already active: nothing to approve.`,
        },
      };
    }
    return {
      status: 200,
      body: {
        message: `Subscription ${token} is ${sub.status}: nothing to approve.`,
      },
    };
  }

  const order = await getOrderById(token);
  if (!order) return notFound(`Order ${token} not found`);

  // A card order parked on a 3D Secure challenge: this leg IS the challenge.
  // The buyer authenticates at their issuer, the order becomes APPROVED, and
  // the authentication result the card's test case documents becomes readable
  // on the order (lib/emulator/payment-source.ts).
  const authenticated = completeCardChallenge(order.id);
  if (authenticated?.card) {
    await setPaymentStatus(order.id, "APPROVED");
    const result = authenticated.card.threeDSecure;
    const shift = result?.liabilityShift ?? "UNKNOWN";
    return {
      status: 200,
      body: {
        message:
          `3D Secure authentication simulated: order ${order.id} is APPROVED ` +
          `and payment_source.card.authentication_result reads ` +
          `liability_shift ${shift}` +
          (result?.authenticationStatus
            ? `, authentication_status ${result.authenticationStatus}`
            : "") +
          (result?.enrollmentStatus
            ? `, enrollment_status ${result.enrollmentStatus}`
            : "") +
          `. Capture it with an empty payload next, exactly like production.` +
          (shift === "POSSIBLE"
            ? ""
            : " PayPal's own guidance for a liability shift that is not POSSIBLE is not to continue with the authorization: the chargeback stays with you."),
      },
    };
  }

  if (order.status === "PENDING") {
    await setPaymentStatus(order.id, "APPROVED");
    return {
      status: 200,
      body: {
        message: `Buyer approval simulated: order ${order.id} is APPROVED. Call POST /v2/checkout/orders/${order.id}/capture next, exactly like production.`,
      },
    };
  }
  if (order.status === "APPROVED") {
    return {
      status: 200,
      body: {
        message: `Order ${order.id} is already approved: capture it next.`,
      },
    };
  }
  return {
    status: 200,
    body: {
      message: `Order ${order.id} is ${order.status}: nothing to approve.`,
    },
  };
}

/**
 * What the buyer's Cancel at checkout leaves behind, for a caller that stands
 * in for the buyer without a browser (the MCP `cancel_approval` tool, #1185).
 *
 * Real PayPal changes nothing on cancel: the order stays unapproved, a new
 * subscription stays APPROVAL_PENDING, a plan change stays pending, and the
 * buyer is sent to the create's `cancel_url` with the return query
 * lib/approval-redirect.ts states (`?token=` for an order, the subscription
 * query for an `I-` id), exactly what the approval page's Cancel button
 * builds (components/approval/approve-buttons.tsx). So this reads and never
 * writes, and never fetches the URL: following it is the app's job.
 *
 * "Awaits the buyer" is the same rule `handleApprove` acts on above: a
 * PENDING order, an APPROVAL_PENDING subscription, or an ACTIVE one with a
 * pending revise. Anything else has nothing to cancel and is refused with
 * its status named. Unknown ids answer `handleApprove`'s own sentences, with
 * the approval page's next step.
 *
 * An order's status is the one the Orders API answers for it
 * (`orderWireStatus`: CREATED or PAYER_ACTION_REQUIRED while unapproved),
 * not the stored row's PENDING, so an agent can compare it with what
 * `GET /v2/checkout/orders/{id}` said. A subscription's stored status is
 * already the API's word.
 */
export interface CancelledApproval {
  /** Always false: a cancel changes nothing, here or at PayPal. */
  changed: false;
  /** The status the Orders or Subscriptions API reports for it. */
  status: string;
  /** cancel_url with PayPal's query appended, or null when none was sent. */
  cancelUrl: string | null;
  /** A cancel_url the create sent and PayPal Emulator will not follow. */
  ignoredCancelUrl?: IgnoredReturnUrl;
  message: string;
}

export type CancelApproval =
  { ok: true; answer: CancelledApproval } | { ok: false; error: string };

export async function cancelApproval(token: string): Promise<CancelApproval> {
  let noun: "Order" | "Subscription";
  /** The API's word, for `answer.status` (see CancelledApproval). */
  let status: string;
  /**
   * The stored word, for the refusal: the one `handleApprove` names for the
   * same row ("is DECLINED: nothing to approve"). The wire status reads a
   * declined capture's row as CREATED, the awaiting word, which would make
   * "is CREATED: nothing awaits the buyer's approval" contradict itself.
   */
  let storedStatus: string;
  let pending: string | null;
  if (token.startsWith("I-")) {
    const sub = await getSubscriberById(token);
    if (!sub) {
      return {
        ok: false,
        error: `Subscription ${token} not found. ${APPROVAL_NOT_FOUND_NEXT_STEP}`,
      };
    }
    noun = "Subscription";
    status = sub.status;
    storedStatus = sub.status;
    const revise = getPendingRevise(token);
    pending =
      sub.status === "APPROVAL_PENDING"
        ? `subscription ${token} is still APPROVAL_PENDING`
        : revise && sub.status === "ACTIVE"
          ? `subscription ${token} stays ACTIVE on its current plan, and the change to ${revise.planName} still awaits approval`
          : null;
  } else {
    const order = await getOrderById(token);
    if (!order) {
      return {
        ok: false,
        error: `Order ${token} not found. ${APPROVAL_NOT_FOUND_NEXT_STEP}`,
      };
    }
    noun = "Order";
    status = orderWireStatus(order, getPaymentSource(order.id));
    storedStatus = order.status;
    pending =
      order.status === "PENDING"
        ? `order ${token} is still ${status} (not approved)`
        : null;
  }
  if (pending === null) {
    return {
      ok: false,
      error: `${noun} ${token} is ${storedStatus}: nothing awaits the buyer's approval, so there is nothing to cancel.`,
    };
  }

  const { cancelUrl, ignoredCancelUrl } = getApprovalContext(token);
  const redirect = cancelUrl
    ? approvalRedirectUrl(cancelUrl, token, "cancelled")
    : null;
  const kind = noun.toLowerCase();
  const where = redirect
    ? `PayPal sends the buyer to ${redirect}.`
    : ignoredCancelUrl
      ? `The ${kind}'s cancel_url (${ignoredCancelUrl.value}) is not one PayPal Emulator follows, so there is no page to send the buyer to.`
      : `The ${kind} named no cancel_url, so there is no page to send the buyer to.`;
  return {
    ok: true,
    answer: {
      changed: false,
      status,
      cancelUrl: redirect,
      ...(ignoredCancelUrl ? { ignoredCancelUrl } : {}),
      message: `Buyer cancel simulated: ${pending}, and nothing changed, exactly like production. ${where} It can still be approved.`,
    },
  };
}
