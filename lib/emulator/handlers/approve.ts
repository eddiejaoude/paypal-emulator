/**
 * Buyer approval — the leg that happens on paypal.com in production.
 *
 * Offline there is no checkout UI, so visiting the `approve` link every
 * create response carries stands in for the buyer: an order flips to
 * APPROVED (capture works next), a subscription activates — or parks in
 * APPROVED when its start_time is still in the future — and a pending plan
 * change (revise) is applied.
 *
 * It writes to Studio's store directly rather than calling the Orders or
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
import { completeCardChallenge } from "@/lib/emulator/payment-source";
import { getVaultTokenById } from "@/lib/vault-store";
import { approveSetupToken } from "@/lib/emulator/handlers/vault";
import { notFound, type EmulatorResponse } from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";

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
      "Missing token — expected /approve?token=<order or subscription id>",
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
        amount: revise.price,
        currency: revise.currency,
      });
      clearPendingRevise(token);
      fireWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED, {
        id: sub.id,
        type: "subscription",
        amount: revise.price,
        currency: revise.currency,
        customer: sub.email,
        planId: revise.planId,
        planName: revise.planName,
        status: "ACTIVE",
      });
      return {
        status: 200,
        body: {
          message: `Plan change approved — subscription ${token} is now on ${revise.planName} and BILLING.SUBSCRIPTION.UPDATED fired, exactly like production.`,
        },
      };
    }

    if (sub.status === "APPROVAL_PENDING") {
      // A future start_time (stored as the row's next billing date at create)
      // means the buyer's approval does NOT start billing: real PayPal parks
      // the subscription in APPROVED until the clock reaches the start, and
      // fires no ACTIVATED webhook until it activates. Offline, the row's
      // "Start billing" simulation stands in for that clock. The "—" test
      // reads historical data, not anything the UI writes now: rows stored
      // before #337 still hold it. Keep it (#578).
      const startsLater =
        sub.nextBillingDate !== "—" &&
        !Number.isNaN(Date.parse(sub.nextBillingDate)) &&
        Date.parse(sub.nextBillingDate) > Date.now();
      if (startsLater) {
        await updateSubscriberStatus(token, "APPROVED", sub.nextBillingDate);
        return {
          status: 200,
          body: {
            message: `Buyer approval simulated — subscription ${token} is APPROVED and billing starts on ${sub.nextBillingDate}. No BILLING.SUBSCRIPTION.ACTIVATED fires until PayPal activates it, exactly like production.`,
          },
        };
      }

      // Trial plans activate WITHOUT a payment: the next billing date is the
      // trial end, and the first real PAYMENT.SALE.COMPLETED only fires when
      // the trial converts (the row's "End trial" button, standing in for
      // the calendar).
      const plans = await getSyncedPlans().catch(() => []);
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
        amount: sub.amount,
        currency: sub.currency,
        customer: sub.email,
        planId: sub.planId,
        planName: sub.planName,
        status: "ACTIVE",
      });
      return {
        status: 200,
        body: {
          message: `Buyer approval simulated — subscription ${token} is ACTIVE and BILLING.SUBSCRIPTION.ACTIVATED fired, exactly like production.`,
        },
      };
    }
    if (sub.status === "APPROVED") {
      return {
        status: 200,
        body: {
          message: `Subscription ${token} is already approved — billing starts on ${sub.nextBillingDate}.`,
        },
      };
    }
    if (sub.status === "ACTIVE") {
      return {
        status: 200,
        body: {
          message: `Subscription ${token} is already active — nothing to approve.`,
        },
      };
    }
    return {
      status: 200,
      body: {
        message: `Subscription ${token} is ${sub.status} — nothing to approve.`,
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
          `3D Secure authentication simulated — order ${order.id} is APPROVED ` +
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
            : " PayPal's own guidance for a liability shift that is not POSSIBLE is not to continue with the authorization — the chargeback stays with you."),
      },
    };
  }

  if (order.status === "PENDING") {
    await setPaymentStatus(order.id, "APPROVED");
    return {
      status: 200,
      body: {
        message: `Buyer approval simulated — order ${order.id} is APPROVED. Call POST /v2/checkout/orders/${order.id}/capture next, exactly like production.`,
      },
    };
  }
  if (order.status === "APPROVED") {
    return {
      status: 200,
      body: {
        message: `Order ${order.id} is already approved — capture it next.`,
      },
    };
  }
  return {
    status: 200,
    body: {
      message: `Order ${order.id} is ${order.status} — nothing to approve.`,
    },
  };
}
