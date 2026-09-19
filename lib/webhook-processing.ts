/**
 * Shared webhook event → local state processing.
 *
 * Parses an incoming PayPal webhook body and updates the relevant SQLite
 * tables so subscribers and payment statuses stay current without a manual
 * sync. Used by the webhook route (tunnel deliveries whose signature PayPal
 * verified) and by the poller (events fetched from PayPal's own API, whose
 * authenticity comes from provenance) — one implementation, so the two
 * ingestion paths can never apply different transitions.
 *
 * Errors are the caller's concern; both callers deliberately swallow them so
 * a processing hiccup never breaks event receipt.
 */

import "server-only";

import {
  upsertSubscriber,
  updateSubscriberStatus,
  updateSubscriberPlan,
} from "@/lib/sync-store";
import { WEBHOOK_EVENTS } from "@/types";
import {
  isDocumentedSubscriptionStatus,
  NEXT_BILLING_UNSET,
  parseSubscriptionStatus,
} from "@/lib/subscription-status";
import type { Subscriber } from "@/types";
import { nowIso } from "@/lib/now";

export async function processWebhookEvent(
  eventType: string,
  rawBody: string,
): Promise<void> {
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return; // malformed — nothing to process
  }
  // `null` is valid JSON but has no fields; reading `.resource` off it would
  // throw, and a body with nothing in it is the same "nothing to process" as
  // one that failed to parse.
  if (typeof payload !== "object" || payload === null) return;

  const resource = payload.resource as Record<string, unknown> | undefined;
  if (!resource) return;

  // ── Billing subscription events ──────────────────────────────────────────

  if (eventType.startsWith("BILLING.SUBSCRIPTION.")) {
    const subId = String(resource.id ?? "");
    if (!subId) return;

    // Extract subscriber email
    const subscriber = resource.subscriber as
      Record<string, unknown> | undefined;
    const email = String(subscriber?.email_address ?? "");

    // Extract next billing date
    const billingInfo = resource.billing_info as
      Record<string, unknown> | undefined;
    const nextBillingDate = String(
      billingInfo?.next_billing_time ?? NEXT_BILLING_UNSET,
    );

    // Extract plan details from the plan link or id
    const planId = String(resource.plan_id ?? "");
    const planName = String(
      (resource.plan as Record<string, unknown>)?.name ?? planId,
    );

    // Extract amount from billing_info.last_payment or plan override
    const lastPayment = billingInfo?.last_payment as
      Record<string, unknown> | undefined;
    const amountObj = lastPayment?.amount as
      Record<string, unknown> | undefined;
    const amount = parseFloat(String(amountObj?.value ?? "0"));
    const currency = String(amountObj?.currency_code ?? "USD");

    const createdAt = String(resource.create_time ?? nowIso());

    switch (eventType) {
      case WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED: {
        const sub: Subscriber = {
          id: subId,
          planId,
          planName,
          email,
          status: "ACTIVE",
          nextBillingDate,
          amount,
          currency,
          createdAt,
        };
        await upsertSubscriber(sub);
        break;
      }
      case WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED: {
        // A plan change (revise) — re-map the local record to the plan the
        // resource now carries. Entitlement re-mapping is the developer's
        // handler's job; Studio just mirrors the subscription.
        if (planId) {
          await updateSubscriberPlan(subId, {
            planId,
            planName,
            amount,
            currency,
          });
        }
        break;
      }
      case WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED:
        await updateSubscriberStatus(subId, "CANCELLED");
        break;
      case WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED:
        await updateSubscriberStatus(subId, "SUSPENDED");
        break;
      // The term ran out. PayPal's clock fires this, and a subscription that
      // keeps reading ACTIVE afterwards is a subscription whose access never
      // ends — the whole reason the event exists.
      case WEBHOOK_EVENTS.SUBSCRIPTION_EXPIRED:
        await updateSubscriberStatus(subId, "EXPIRED");
        break;
      case WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED: {
        // A failed payment does not itself suspend a subscription — PayPal
        // retries per the plan's payment_preferences and emits
        // BILLING.SUBSCRIPTION.SUSPENDED only if it gives up. The delivered
        // subscription resource carries its real status; mirror that instead
        // of inventing a transition — and only when PayPal named a status
        // this build documents, since writing UNKNOWN over a status Studio
        // already knows would lose information the event never contested.
        const status = parseSubscriptionStatus(resource.status);
        if (isDocumentedSubscriptionStatus(status)) {
          await updateSubscriberStatus(subId, status);
        }
        break;
      }
    }
    return;
  }

  // ── Subscription payments ─────────────────────────────────────────────────
  //
  // Successful subscription billing arrives as PAYMENT.SALE.COMPLETED (a v1
  // sale resource), NOT as a BILLING.SUBSCRIPTION.* event. The sale carries
  // its subscription id in billing_agreement_id; a completed payment means
  // the subscription is active.
  if (eventType === WEBHOOK_EVENTS.SALE_COMPLETED) {
    const subId = String(resource.billing_agreement_id ?? "");
    if (subId) await updateSubscriberStatus(subId, "ACTIVE");
  }
}
