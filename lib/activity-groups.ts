/**
 * Activity groups (#984): the Activity page's feed, correlated.
 *
 * The feed (lib/activity.ts) is payments, webhook deliveries and subscribers
 * merged newest first, one row each. A capture, its webhook and the refund
 * that followed are three unrelated-looking rows there. This folds the same
 * items into one group per payment or subscription, with the deliveries that
 * name it, so a developer can read one transaction as a sequence.
 *
 * The correlation is explicit ids only, and the same ids every other surface
 * matches on (paymentIdsNamedBy and subscriptionIdsNamedBy in
 * lib/request-correlation.ts):
 *
 *   • a payment is keyed by PayPal Emulator's row key. For an order that IS the order
 *     id a capture, authorization or refund delivery names in
 *     `relatedOrderId`, which is how the Payments timeline attaches them.
 *     For a Transaction Search reporting row it is the key lib/payment-key.ts
 *     derives, never `transaction_id`: PayPal documents that one
 *     transaction_id can cover several reporting rows, so two rows sharing
 *     one stay two groups, and a delivery naming that transaction_id joins
 *     neither. That is also what the Payments timeline does with it.
 *   • a subscription is keyed by its id, which BILLING.SUBSCRIPTION.*
 *     deliveries carry as their resource and sale deliveries as
 *     `relatedSubscriptionId`.
 *   • a delivery joins a payment or subscription in the same read that it
 *     names. When none is there, a delivery still groups with the other
 *     deliveries naming the same order or subscription: the one it links
 *     back to (`relatedOrderId`, the link journey inspection follows from a
 *     delivery to its order, or `relatedSubscriptionId`), else its own
 *     resource when PayPal's `resource_type` says that is an order or a
 *     subscription. Anything else is a group of one.
 *
 * Nothing is inferred from timestamps, amounts or the shape of an id: two
 * checkouts running at once interleave, and a guessed edge between two
 * payment records reads exactly like a true one.
 *
 * Pure and free of "server-only", like lib/request-correlation.ts, so the unit
 * tests exercise it without a database.
 */

import type { EventRefs } from "@/lib/event-mapping";
import {
  paymentIdsNamedBy,
  subscriptionIdsNamedBy,
} from "@/lib/request-correlation";
import type {
  ActivityGroup,
  ActivityGroupChild,
  ActivityGroupSubject,
  ActivityItem,
  ActivityItemDetail,
} from "@/types";

/**
 * One feed item and the facts its group needs, as lib/activity.ts reads them.
 * A delivery also carries its cross-references beyond its resource id, which
 * are what correlate it; they are never shown.
 */
export interface ActivityEntry {
  item: ActivityItem;
  detail: ActivityItemDetail;
  refs?: Omit<EventRefs, "resourceId">;
}

/**
 * PayPal's `resource_type` for an Orders v2 order and for a Subscriptions v1
 * subscription: the delivery's own statement of what its resource IS, so
 * CHECKOUT.ORDER.APPROVED names its order and BILLING.SUBSCRIPTION.* its
 * subscription without anything being read off the id.
 */
const ORDER_RESOURCE_TYPE = "checkout-order";
const SUBSCRIPTION_RESOURCE_TYPE = "subscription";

const paymentKey = (rowKey: string) => `payment:${rowKey}`;
const subscriptionKey = (id: string) => `subscription:${id}`;
const time = (iso: string) => new Date(iso).getTime();

/**
 * The group an entry belongs to, and what that group is about as far as this
 * entry can tell. `subject` is null for a delivery that joins a payment or
 * subscription in the read: the record itself names the group.
 */
function placeEntry(
  entry: ActivityEntry,
  records: ReadonlySet<string>,
): { key: string; subject: ActivityGroupSubject | null } {
  const { item, detail } = entry;
  if (detail.kind === "payment") {
    return {
      key: paymentKey(detail.rowKey),
      subject: {
        kind: "payment",
        id: detail.resourceId,
        rowKey: detail.rowKey,
        // The record's own page, addressed by row key as the Payments
        // table's id link is (components/dashboard/payments-client.tsx).
        href: `/dashboard/payments/${encodeURIComponent(detail.rowKey)}`,
      },
    };
  }
  if (detail.kind === "subscriber") {
    return {
      key: subscriptionKey(detail.resourceId),
      subject: { kind: "subscription", id: detail.resourceId, href: item.href },
    };
  }

  const refs = {
    resourceId: detail.resourceId,
    relatedOrderId: entry.refs?.relatedOrderId,
    relatedSubscriptionId: entry.refs?.relatedSubscriptionId,
  };
  const named = [
    ...paymentIdsNamedBy(refs).map(paymentKey),
    ...subscriptionIdsNamedBy(refs).map(subscriptionKey),
  ].find((key) => records.has(key));
  if (named) return { key: named, subject: null };

  // No record in the read, but an explicit order or subscription: the one a
  // capture, refund or sale links back to, else the delivery's own resource
  // when PayPal typed it as one. Grouping with the other deliveries naming it
  // keeps an approval and the capture after it together. The order id IS the
  // order's row key, so the subject addresses it the way a record would.
  const resourceType = entry.refs?.resourceType;
  const orderId =
    refs.relatedOrderId ||
    (resourceType === ORDER_RESOURCE_TYPE ? refs.resourceId : "");
  if (orderId) {
    return {
      key: paymentKey(orderId),
      subject: {
        kind: "payment",
        id: orderId,
        rowKey: orderId,
        href: "/dashboard/payments",
      },
    };
  }
  const subscriptionId =
    refs.relatedSubscriptionId ||
    (resourceType === SUBSCRIPTION_RESOURCE_TYPE ? refs.resourceId : "");
  if (subscriptionId) {
    return {
      key: subscriptionKey(subscriptionId),
      subject: {
        kind: "subscription",
        id: subscriptionId,
        href: "/dashboard/subscriptions",
      },
    };
  }
  return {
    key: `item:${item.id}`,
    subject: {
      kind: "webhook",
      id: detail.resourceId || item.label,
      deliveryId: detail.deliveryId,
      href: item.href,
    },
  };
}

interface Accumulating {
  subject: ActivityGroupSubject | null;
  /** The group's payment or subscriber is among the entries read. */
  hasRecord: boolean;
  /** Newest first, as the feed met them. */
  children: ActivityGroupChild[];
}

/**
 * Fold a feed window into groups.
 *
 * `entries` is the feed as lib/activity.ts builds it: newest first, already
 * cut to `limit`. Groups come back newest first by their latest child, which
 * is the order the feed itself would put them in; children oldest first.
 * Grouping happens BEFORE the page slices, so a page never splits a group.
 *
 * A window that came back full (`entries.length >= limit`) may have cut
 * older activity, and a payment or subscription group can be missing part
 * of its story in two ways, both flagged as `truncated`:
 *
 *   • its payment or subscription is not in the window, so the deliveries
 *     here belong to a story that started further back;
 *   • its oldest child sits at the window's oldest instant, where items
 *     sharing that instant may have been cut.
 *
 * A payment's or subscription's deliveries arrive after it was created, so a
 * group whose record is in the window and clear of the edge is whole. A group
 * of one uncorrelated delivery is whole by definition. A window that is not
 * full read every source to the end, so nothing is missing from any group.
 */
export function groupActivity(
  entries: readonly ActivityEntry[],
  limit: number,
): ActivityGroup[] {
  const records = new Set<string>();
  for (const { detail } of entries) {
    if (detail.kind === "payment") records.add(paymentKey(detail.rowKey));
    if (detail.kind === "subscriber") {
      records.add(subscriptionKey(detail.resourceId));
    }
  }

  // A Map keeps the order each group was first met in the newest-first feed,
  // i.e. by its latest child, with the feed's own tie-break for one instant.
  const byKey = new Map<string, Accumulating>();
  for (const entry of entries) {
    const { key, subject } = placeEntry(entry, records);
    const isRecord = entry.detail.kind !== "webhook";
    const child = { ...entry.item, ...entry.detail };
    const group = byKey.get(key);
    if (!group) {
      byKey.set(key, { subject, hasRecord: isRecord, children: [child] });
      continue;
    }
    group.children.push(child);
    // The record's own subject wins over one a delivery inferred.
    if (isRecord || !group.subject) group.subject = subject ?? group.subject;
    group.hasRecord ||= isRecord;
  }

  const oldestEntry = entries[entries.length - 1];
  const windowEdge =
    entries.length >= limit && oldestEntry
      ? time(oldestEntry.item.timestamp)
      : null;

  const groups: ActivityGroup[] = [];
  for (const [key, { subject, hasRecord, children: newestFirst }] of byKey) {
    // A stable sort of the feed's own order: two children at one instant
    // keep the order the feed gave them (a payment before its delivery).
    const children = [...newestFirst].sort(
      (a, b) => time(a.timestamp) - time(b.timestamp),
    );
    const oldest = children[0];
    // The timeline's last entry, so the collapsed row reports what the
    // expanded one ends on.
    const latest = children[children.length - 1];
    // Every group is created with a child, and a delivery only joins a
    // record's group when that record was read, so neither is ever missing.
    if (!latest || !oldest || !subject) continue;
    groups.push({
      id: key,
      subject,
      children,
      latest,
      truncated:
        subject.kind !== "webhook" &&
        windowEdge !== null &&
        (!hasRecord || time(oldest.timestamp) <= windowEdge),
    });
  }
  return groups;
}
