/**
 * Subscriptions v1 resource → the price PayPal Emulator stores for a subscriber.
 *
 * Two callers meet the same resource: the buyer-approval return fetches a
 * subscription by id (lib/approval-sync.ts) and a BILLING.SUBSCRIPTION.*
 * delivery carries one (lib/webhook-processing.ts). Both price it by the
 * rules here, so they cannot price the same resource differently: the
 * webhook path once stored `0 USD` for every subscription with no last
 * payment while the approval path took the synced plan's price (issue #840).
 *
 * A subscription resource never carries its plan's price. What it can carry
 * is `billing_info.last_payment`, which a subscription in its first cycle (a
 * trial, or an activation that arrives before the first charge) does not
 * have. The plan is the only other source: PayPal Emulator's synced copy, else
 * PayPal's own answer for it. When neither states a price this module says
 * so with null and invents nothing. What happens then is each caller's
 * decision, and they differ: the approval return stores the row with its
 * price unknown so the buyer's approval is not lost (issue #881), and the
 * webhook processor refuses the event so it is recorded as not applied.
 */

import "server-only";

import { getSyncedPlans } from "@/lib/sync-store";
import { fetchPayPalPlanPricing, type PlanTerms } from "@/lib/paypal-api";
import { parseWireMoney, type Money, type WireMoney } from "@/lib/money";

/**
 * The price to store for a subscription: what the buyer last paid when PayPal
 * reports a payment, otherwise the plan's recurring price, otherwise null.
 * The last payment wins because what the buyer was charged beats what the
 * plan says now: a mid-cycle price change would otherwise rewrite history.
 */
export function subscriptionPrice(
  lastPayment: WireMoney | undefined,
  plan: PlanTerms | undefined,
): Money | null {
  return parseWireMoney(lastPayment) ?? plan?.price ?? null;
}

/**
 * What the plan `planId` names states, or undefined when there is no id or
 * PayPal has no such plan.
 *
 * The synced copy first, then PayPal itself: no plan sync writes to
 * `subscribers`, so a subscription priced by a plan PayPal Emulator has not synced
 * would otherwise never be priced at all. `token` is asked only on that miss,
 * and must belong to the profile the subscription does. An unreadable plans
 * table counts as a miss rather than a failure, because a machine that has
 * never synced plans has no table to read. A failed PayPal read is thrown
 * for the caller to handle: the approval return and an update to a stored
 * subscriber carry on without the plan, and only a subscriber that would
 * otherwise have no price at all is refused.
 */
export async function resolvePlan(
  planId: string | undefined,
  token: () => Promise<string>,
): Promise<PlanTerms | undefined> {
  if (!planId) return undefined;
  const synced = (await getSyncedPlans().catch(() => [])).find(
    (p) => p.id === planId,
  );
  // A synced plan with no fixed price answers null here exactly as PayPal's
  // own read does below, so the branch taken never decides the price (#890).
  if (synced) return { name: synced.name, price: synced.price };
  return (await fetchPayPalPlanPricing(await token(), planId)) ?? undefined;
}
