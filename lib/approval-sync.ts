/**
 * Real-PayPal approval sync — the read a buyer-approval return triggers.
 *
 * After a real PayPal buyer approves a subscription or order on paypal.com
 * they are redirected to Studio's /approve route (see lib/approval-return.ts).
 * The resource does not yet exist in Studio's mirror — no webhook may have
 * arrived, and there is no list-all-subscribers API — so the page fetches the
 * single resource and upserts it, so the dashboard shows the real status right
 * away. Mapping mirrors lib/webhook-processing.ts (subscriptions) and the
 * emulator's order writer (lib/emulator/handlers/orders.ts).
 *
 * Reads only: no capture, no activation. Whether the buyer's next step (an
 * order capture) is allowed is a separate, mode-gated question the page asks.
 */

import "server-only";

import {
  getPayPalToken,
  fetchPayPalOrderById,
  fetchPayPalSubscriptionById,
  type PayPalSubscriptionDetail,
} from "@/lib/paypal-api";
import {
  insertPayment,
  upsertSubscriber,
  getSyncedPlans,
} from "@/lib/sync-store";
import { orderFromDetail } from "@/lib/order-mapping";
import {
  NEXT_BILLING_UNSET,
  parseSubscriptionStatus,
} from "@/lib/subscription-status";
import type { Order, Subscriber } from "@/types";
import { nowIso } from "@/lib/now";

/** Map a fetched subscription into Studio's Subscriber row. */
async function subscriberFromDetail(
  detail: PayPalSubscriptionDetail,
): Promise<Subscriber> {
  const planId = detail.plan_id ?? "";
  const lastPayment = detail.billing_info?.last_payment?.amount;

  // The subscription resource does not carry the plan's name or price. Prefer
  // the last payment for the amount; fall back to the synced plan for both the
  // name and the recurring price when there has been no payment yet.
  const plan = planId
    ? (await getSyncedPlans().catch(() => [])).find((p) => p.id === planId)
    : undefined;

  return {
    id: detail.id,
    planId,
    planName: detail.plan?.name ?? plan?.name ?? planId,
    email: detail.subscriber?.email_address ?? "",
    status: parseSubscriptionStatus(detail.status),
    nextBillingDate:
      detail.billing_info?.next_billing_time ?? NEXT_BILLING_UNSET,
    amount: lastPayment
      ? parseFloat(lastPayment.value ?? "0") || 0
      : (plan?.price ?? 0),
    currency: lastPayment?.currency_code ?? plan?.currency ?? "USD",
    createdAt: detail.create_time ?? nowIso(),
  };
}

/**
 * Fetch a subscription by id and upsert it into the sync store, returning the
 * stored row (or null when PayPal has no such subscription).
 */
export async function syncApprovedSubscription(
  id: string,
): Promise<Subscriber | null> {
  const token = await getPayPalToken();
  const detail = await fetchPayPalSubscriptionById(token, id);
  if (!detail) return null;
  const sub = await subscriberFromDetail(detail);
  await upsertSubscriber(sub);
  return sub;
}

/**
 * What a buyer-approval order read ended in.
 *
 * Three outcomes, kept apart because two of them store nothing for reasons a
 * developer debugging their own checkout must not see conflated: PayPal has
 * no such order, and PayPal answered with an order that carries no money (see
 * orderFromDetail, which refuses to guess a currency). Telling the second one
 * it was "not found" would be a false statement about a real order.
 */
export type ApprovedOrderSync =
  /** Mapped and written to the store; `order` is the row the page shows. */
  | { kind: "stored"; order: Order }
  /** PayPal reports no such order: a wrong id, or another account's. */
  | { kind: "not-found" }
  /** The order exists, and its representation carries no usable amount. */
  | { kind: "no-amount" };

/**
 * Fetch an order by id and, when it reports an amount, upsert it into the sync
 * store. The three outcomes are the caller's to name: see ApprovedOrderSync.
 */
export async function syncApprovedOrder(
  id: string,
): Promise<ApprovedOrderSync> {
  const token = await getPayPalToken();
  const detail = await fetchPayPalOrderById(token, id);
  if (!detail) return { kind: "not-found" };
  const order = orderFromDetail(detail);
  if (!order) return { kind: "no-amount" };
  // "orders_api": a real order read straight from Orders v2, ahead of the
  // Transaction Search row that will later report it as settled money.
  await insertPayment(order, "orders_api");
  return { kind: "stored", order };
}
