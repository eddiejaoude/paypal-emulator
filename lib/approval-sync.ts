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
  type PayPalOrderDetail,
  type PayPalSubscriptionDetail,
} from "@/lib/paypal-api";
import {
  insertPayment,
  upsertSubscriber,
  getSyncedPlans,
} from "@/lib/sync-store";
import { parseSubscriptionStatus } from "@/lib/subscription-status";
import type { Order, PaymentStatus, Subscriber } from "@/types";
import { nowIso } from "@/lib/now";

/**
 * Map an Orders v2 wire status to the row status Studio stores. CREATED is a
 * created-but-unapproved order, which Studio's payments model calls PENDING
 * (its own label, matching the emulator's writer); APPROVED / COMPLETED /
 * VOIDED are already PaymentStatus values.
 */
function orderStatusFromWire(status: string): PaymentStatus {
  switch (status) {
    case "APPROVED":
      return "APPROVED";
    case "COMPLETED":
      return "COMPLETED";
    case "VOIDED":
      return "VOIDED";
    default:
      return "PENDING";
  }
}

/** A payer's display name from PayPal's name object, or undefined. */
function payerName(name?: {
  given_name?: string;
  surname?: string;
}): string | undefined {
  const full = [name?.given_name, name?.surname]
    .filter(Boolean)
    .join(" ")
    .trim();
  return full || undefined;
}

/** Map a fetched order into Studio's Order row. */
function orderFromDetail(detail: PayPalOrderDetail): Order {
  const amount = detail.purchase_units?.[0]?.amount;
  return {
    kind: "order",
    id: detail.id,
    status: orderStatusFromWire(detail.status),
    amount: parseFloat(amount?.value ?? "0") || 0,
    currency: amount?.currency_code ?? "USD",
    customer: detail.payer?.email_address ?? "",
    customerName: payerName(detail.payer?.name),
    createdAt: detail.create_time ?? nowIso(),
    intent: detail.intent === "AUTHORIZE" ? "AUTHORIZE" : "CAPTURE",
  };
}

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
    nextBillingDate: detail.billing_info?.next_billing_time ?? "—",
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
 * Fetch an order by id and upsert it into the sync store, returning the stored
 * row (or null when PayPal has no such order).
 */
export async function syncApprovedOrder(id: string): Promise<Order | null> {
  const token = await getPayPalToken();
  const detail = await fetchPayPalOrderById(token, id);
  if (!detail) return null;
  const order = orderFromDetail(detail);
  await insertPayment(order);
  return order;
}
