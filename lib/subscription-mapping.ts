/**
 * Subscriptions v1 resource → the price Studio stores for a subscriber.
 *
 * Two callers meet the same resource: the buyer-approval return fetches a
 * subscription by id (lib/approval-sync.ts) and a BILLING.SUBSCRIPTION.*
 * delivery carries one (lib/webhook-processing.ts). The price rules live here
 * so the two cannot disagree again: the webhook path once stored `0 USD` for
 * every subscription with no last payment while the approval path took the
 * synced plan's price (issue #840).
 *
 * A subscription resource never carries its plan's price. What it can carry
 * is `billing_info.last_payment`, which a subscription in its first cycle (a
 * trial, or an activation that arrives before the first charge) does not
 * have. The synced plan is the only other source, and when neither speaks
 * there is no price: nothing here invents an amount or a currency.
 */

import "server-only";

import { getSyncedPlans } from "@/lib/sync-store";
import type { BillingPlan } from "@/types";

/** An amount and its currency, which never travel apart. */
export interface SubscriptionPrice {
  amount: number;
  currency: string;
}

/**
 * A Subscriptions v1 money object as the wire carries it. Unvalidated: a
 * delivered body reaches this module as parsed JSON, so either half may be
 * missing or of the wrong type.
 */
export interface WireMoney {
  value?: unknown;
  currency_code?: unknown;
}

/**
 * The price a last payment states, or null when either half is missing or
 * unreadable. Both halves must be text and the value a finite number: a
 * `currency_code` with no `value` is not a payment of zero.
 */
export function lastPaymentPrice(
  money: WireMoney | undefined,
): SubscriptionPrice | null {
  if (
    typeof money?.value !== "string" ||
    typeof money.currency_code !== "string" ||
    money.currency_code === ""
  ) {
    return null;
  }
  const amount = Number.parseFloat(money.value);
  if (!Number.isFinite(amount)) return null;
  return { amount, currency: money.currency_code };
}

/**
 * The price to store for a subscription: what the buyer last paid when PayPal
 * reports a payment, otherwise the synced plan's recurring price, otherwise
 * null. The last payment wins because what the buyer was charged beats what
 * the plan says now: a mid-cycle price change would otherwise rewrite history.
 */
export function subscriptionPrice(
  lastPayment: WireMoney | undefined,
  plan: BillingPlan | undefined,
): SubscriptionPrice | null {
  return (
    lastPaymentPrice(lastPayment) ??
    (plan ? { amount: plan.price, currency: plan.currency } : null)
  );
}

/**
 * The synced plan `planId` names, or undefined when there is no id, no such
 * plan, or no readable plans table. A machine that has never synced plans has
 * no table to read, and an approval or a delivery must still land.
 */
export async function findSyncedPlan(
  planId: string | undefined,
): Promise<BillingPlan | undefined> {
  if (!planId) return undefined;
  return (await getSyncedPlans().catch(() => [])).find((p) => p.id === planId);
}
