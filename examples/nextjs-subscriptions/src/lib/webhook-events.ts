import "server-only";

import { parseMoney } from "@/lib/paypal";
import {
  type StoredSubscription,
  type StoreData,
  updateStore,
} from "@/lib/store";
import { isRecord, type UnknownRecord } from "@/lib/type-guards";

export type WebhookOutcome =
  | { kind: "applied"; subscriptionId: string; summary: string }
  | { kind: "duplicate"; subscriptionId: string; summary: string }
  | {
      kind: "ignored";
      reason:
        "unhandled_event_type" | "unknown_subscription" | "unreadable_event";
    };

/**
 * The events this app acts on, and where each one names the subscription it
 * is about. Each family names it differently, and two of them never name it
 * at all:
 *
 * - `BILLING.SUBSCRIPTION.*` carries the subscription, so `resource.id`.
 * - `PAYMENT.SALE.COMPLETED` carries the sale; the subscription is in
 *   `resource.billing_agreement_id`.
 * - `PAYMENT.SALE.REFUNDED` and `PAYMENT.SALE.REVERSED` carry a refund that
 *   names only `resource.sale_id`, so the subscription is whichever one this
 *   app recorded that sale against.
 */
const SUBSCRIPTION_REFERENCE = {
  "BILLING.SUBSCRIPTION.ACTIVATED": "id",
  "BILLING.SUBSCRIPTION.PAYMENT.FAILED": "id",
  "BILLING.SUBSCRIPTION.SUSPENDED": "id",
  "BILLING.SUBSCRIPTION.CANCELLED": "id",
  "BILLING.SUBSCRIPTION.EXPIRED": "id",
  "PAYMENT.SALE.COMPLETED": "billing_agreement_id",
  "PAYMENT.SALE.REFUNDED": "sale_id",
  "PAYMENT.SALE.REVERSED": "sale_id",
} as const;

type HandledEventType = keyof typeof SUBSCRIPTION_REFERENCE;

function isHandledEventType(value: string): value is HandledEventType {
  return Object.hasOwn(SUBSCRIPTION_REFERENCE, value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function subscriptionFor(
  data: StoreData,
  eventType: HandledEventType,
  resource: UnknownRecord,
): StoredSubscription | undefined {
  const reference = SUBSCRIPTION_REFERENCE[eventType];
  const id = text(resource[reference]);
  if (!id) return undefined;
  if (reference !== "sale_id") {
    // Own keys only: on a plain object, `__proto__` finds Object.prototype
    // and every write below would land on it. The store's map has no
    // prototype, but a handler copied from this one may keep a plain object.
    return Object.hasOwn(data.subscriptions, id)
      ? data.subscriptions[id]
      : undefined;
  }
  return Object.values(data.subscriptions).find((subscription) =>
    subscription.sales.some((sale) => sale.id === id),
  );
}

function formatAmount(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const total = text(value.total) ?? text(value.value);
  const currency = text(value.currency) ?? text(value.currency_code);
  return total && currency ? `${total} ${currency}` : null;
}

/**
 * What one verified event does to the subscription it names. Returns the
 * line the account page's event log shows, or null when the event is a
 * duplicate of something already recorded.
 */
function applyToSubscription(
  subscription: StoredSubscription,
  eventType: HandledEventType,
  resource: UnknownRecord,
): string | null {
  switch (eventType) {
    case "BILLING.SUBSCRIPTION.ACTIVATED":
      if (subscription.ended) {
        return "PayPal reported the subscription active, but it has already ended here, so access stays revoked.";
      }
      subscription.access = "granted";
      return "Access granted: PayPal activated the subscription.";

    case "PAYMENT.SALE.COMPLETED": {
      // A sale id is recorded once. PayPal retries a delivery it thinks
      // failed, and each cycle is its own sale, so the sale id, not the
      // event id, is what keeps one payment from counting twice.
      const saleId = text(resource.id);
      if (!saleId) return "PayPal sent a payment without a sale id.";
      if (subscription.sales.some((sale) => sale.id === saleId)) return null;

      const amount = isRecord(resource.amount) ? resource.amount : {};
      subscription.sales.push({
        id: saleId,
        amount: text(amount.total) ?? "unknown",
        currency: text(amount.currency) ?? "",
        billedAt: text(resource.create_time),
        reversal: null,
      });
      const paid = `Payment ${saleId} of ${formatAmount(amount) ?? "an unstated amount"} recorded`;
      if (subscription.ended) {
        return `${paid}. The subscription has ended, so access stays revoked.`;
      }
      subscription.access = "granted";
      return `${paid}: access granted.`;
    }

    case "BILLING.SUBSCRIPTION.PAYMENT.FAILED": {
      const balance = isRecord(resource.billing_info)
        ? parseMoney(resource.billing_info.outstanding_balance)
        : null;
      const owed = balance
        ? ` ${balance.value} ${balance.currencyCode} is outstanding.`
        : "";
      // Past due is a grace period on top of access the customer still has.
      // A subscription already revoked or ended does not get access back
      // because another cycle failed.
      if (subscription.access === "revoked" || subscription.ended) {
        return `A payment failed.${owed}`;
      }
      subscription.access = "past_due";
      return `Past due: a payment failed and PayPal is retrying.${owed}`;
    }

    case "BILLING.SUBSCRIPTION.SUSPENDED":
      subscription.access = "revoked";
      return "Access revoked: PayPal suspended the subscription.";

    case "BILLING.SUBSCRIPTION.CANCELLED":
      subscription.access = "revoked";
      subscription.ended = true;
      return "Access revoked: the subscription was canceled.";

    case "BILLING.SUBSCRIPTION.EXPIRED":
      subscription.access = "revoked";
      subscription.ended = true;
      return "Access revoked: the subscription expired.";

    case "PAYMENT.SALE.REFUNDED":
    case "PAYMENT.SALE.REVERSED": {
      const saleId = text(resource.sale_id);
      const sale = subscription.sales.find((entry) => entry.id === saleId);
      if (!sale) return null;
      const reversed = eventType === "PAYMENT.SALE.REVERSED";
      sale.reversal = reversed ? "reversed" : "refunded";
      const amount = formatAmount(resource.amount) ?? "an unstated amount";
      // What a refund means for access is a product decision. This example
      // records it against the sale and leaves access alone.
      return reversed
        ? `PayPal reversed ${amount} of payment ${sale.id}.`
        : `${amount} of payment ${sale.id} was refunded.`;
    }
  }
}

/**
 * Apply one verified webhook event to the store. Only call this after
 * `verify-webhook-signature` answered `SUCCESS`: nothing here checks where
 * the event came from.
 */
export async function applyWebhookEvent(
  event: unknown,
): Promise<WebhookOutcome> {
  if (!isRecord(event) || !isRecord(event.resource)) {
    return { kind: "ignored", reason: "unreadable_event" };
  }
  const eventId = text(event.id);
  const eventType = text(event.event_type);
  const resource = event.resource;
  if (!eventId || !eventType) {
    return { kind: "ignored", reason: "unreadable_event" };
  }
  if (!isHandledEventType(eventType)) {
    return { kind: "ignored", reason: "unhandled_event_type" };
  }

  return updateStore((data): WebhookOutcome => {
    const subscription = subscriptionFor(data, eventType, resource);
    // A subscription this app did not create, from the emulator's dashboard
    // or another app sharing it. Acknowledged, so PayPal does not retry it.
    if (!subscription) {
      return { kind: "ignored", reason: "unknown_subscription" };
    }

    if (data.processedEventIds.includes(eventId)) {
      return {
        kind: "duplicate",
        subscriptionId: subscription.id,
        summary: `Event ${eventId} was already applied.`,
      };
    }
    data.processedEventIds.push(eventId);

    const summary = applyToSubscription(subscription, eventType, resource);
    const logged =
      summary ??
      "Already recorded: this delivery repeats one the app has, so nothing changed.";
    subscription.events.unshift({
      id: eventId,
      type: eventType,
      receivedAt: new Date().toISOString(),
      summary: logged,
    });
    return summary
      ? { kind: "applied", subscriptionId: subscription.id, summary }
      : { kind: "duplicate", subscriptionId: subscription.id, summary: logged };
  });
}
