/**
 * Activity feed — the single source of truth for the sidebar "Activity" list
 * and the /dashboard/activity page.
 *
 * One builder, four consumers:
 *   • app/dashboard/layout.tsx      — server render for first paint
 *   • app/dashboard/page.tsx        — the Overview's compact panel
 *   • app/dashboard/activity/page   — the full feed, grouped (#984)
 *   • app/api/paypal-emulator/activity/route — client re-fetch after a sync / mock load
 *
 * Keeping the shaping logic here (rather than copy-pasted in each consumer)
 * means the feed can never drift between the server-rendered version, the
 * version the client re-fetches on a `paypal:synced` event, and the page: the
 * page asks the same reader for more entries and groups them, never for
 * different ones.
 */

import {
  countActivityIngestedSince,
  getActivitySeenAt,
} from "@/lib/activity-store";
import { groupActivity, type ActivityEntry } from "@/lib/activity-groups";
import { listPayments, listWebhookEvents, listSubscribers } from "@/lib/paypal";
import { SUBSCRIPTION_STATUS_PRESENTATION } from "@/lib/subscription-status";
import { subscriberHref } from "@/lib/subscriber-href";
import { webhookEventHref } from "@/lib/webhook-event-href";
import { customerLabelFor, paypalIdFor } from "@/types";
import type { ActivityGroup, ActivityItem, ActivityStatus } from "@/types";

/** Max items shown in the sidebar feed. */
export const ACTIVITY_LIMIT = 6;

/** Groups per page on the Activity page. A page never splits a group. */
export const ACTIVITY_PAGE_SIZE = 25;

/**
 * How much history the Activity page pages through.
 *
 * The feed merges three sources that each keep their own full history on
 * their own page, so this is a recent-activity view, not an archive: a cap
 * keeps one render bounded (three capped reads, not three table scans) and
 * the page says so beside the pager. Payments, Webhooks and Subscriptions
 * remain the places where everything is. The page groups these items, so it
 * shows at most this many items in fewer groups, and marks a group the cap
 * may have cut (lib/activity-groups.ts).
 */
export const ACTIVITY_FEED_MAX = 200;

/**
 * The feed's status per subscription status, so the sidebar agrees with the
 * customer timeline: an EXPIRED subscription reads as over, and one in a
 * status this build cannot read is not dressed up as merely pending.
 */
const SUBSCRIBER_STATUS: Record<
  (typeof SUBSCRIPTION_STATUS_PRESENTATION)[keyof typeof SUBSCRIPTION_STATUS_PRESENTATION]["color"],
  ActivityStatus
> = {
  green: "ok",
  amber: "pending",
  zinc: "neutral",
  // The timeline's warning colour: PayPal reported a status this build does
  // not know, which is a thing to look at rather than a thing in flight.
  orange: "blocked",
};

/**
 * Read the most-recent activity entries across payments (orders and reporting
 * transactions alike), received webhook events, and subscribers. Reads
 * through lib/paypal, so it transparently reflects synced data when present
 * and sample data otherwise.
 *
 * `limit` is the number of items the CALLER can show — the sidebar's six, or
 * the page's window. Each source is read to that same cap and the merge keeps
 * the newest `limit` overall, so no source can contribute an item the cap
 * would have included had more been read.
 */
async function readActivityEntries(limit: number): Promise<ActivityEntry[]> {
  // Errors propagate: a broken store should surface via error.tsx, not
  // silently render an empty (or sample) feed as if nothing were wrong.
  const [payments, webhookEvents, subscribers] = await Promise.all([
    listPayments(limit),
    listWebhookEvents(limit),
    listSubscribers(limit),
  ]);

  return [
    ...payments.map((p): ActivityEntry => ({
      item: {
        id: `payment-${p.id}`,
        kind: "payment",
        // PayPal's id — an order id, or a reporting row's transaction_id.
        // The row key keys the feed item, but it is not what a developer
        // recognises at a glance.
        label: paypalIdFor(p),
        sub: customerLabelFor(p),
        // The money travels with its currency and is formatted where it is
        // drawn (#987): a hand-built "$" read a EUR order as "$31".
        amount: { amount: p.amount, currency: p.currency },
        href: "/dashboard/payments",
        timestamp: p.createdAt,
        status:
          p.status === "COMPLETED"
            ? "ok"
            : p.status === "DECLINED"
              ? "failed"
              : // Money that came back, an authorization released, a payment
                // that will never complete: over, and nothing went wrong.
                p.status === "REFUNDED" ||
                  p.status === "PARTIALLY_REFUNDED" ||
                  p.status === "VOIDED"
                ? "neutral"
                : // APPROVED, AUTHORIZED, PENDING — money not settled yet.
                  "pending",
      },
      detail: {
        kind: "payment",
        resourceId: paypalIdFor(p),
        rowKey: p.id,
        amount: { amount: p.amount, currency: p.currency },
      },
    })),
    ...webhookEvents.map((e): ActivityEntry => ({
      item: {
        id: `webhook-${e.id}`,
        kind: "webhook",
        label: e.type.split(".").slice(1).join(".").toLowerCase(),
        // A refused delivery says so in the feed rather than sitting in the
        // amber "pending" pile, where it would read as "still on its way".
        sub:
          e.status === "BLOCKED" ? `blocked · ${e.resourceId}` : e.resourceId,
        title:
          e.status === "BLOCKED"
            ? "PayPal Emulator refused to forward this delivery: its signature did not verify. It was never sent to your app."
            : undefined,
        href: webhookEventHref(e.id),
        timestamp: e.timestamp,
        status:
          e.status === "DELIVERED"
            ? "ok"
            : e.status === "FAILED"
              ? "failed"
              : e.status === "BLOCKED"
                ? "blocked"
                : "pending",
      },
      detail: {
        kind: "webhook",
        resourceId: e.resourceId,
        deliveryId: e.id,
        eventType: e.type,
      },
      refs: {
        resourceType: e.resourceType,
        relatedOrderId: e.relatedOrderId,
        relatedSubscriptionId: e.relatedSubscriptionId,
      },
    })),
    ...subscribers.map((s): ActivityEntry => ({
      item: {
        id: `sub-${s.id}`,
        kind: "subscriber",
        label: s.email.split("@")[0] ?? s.email,
        sub: s.planName,
        href: subscriberHref(s.id),
        timestamp: s.createdAt,
        status:
          SUBSCRIBER_STATUS[SUBSCRIPTION_STATUS_PRESENTATION[s.status].color],
      },
      detail: { kind: "subscriber", resourceId: s.id, plan: s.planName },
    })),
  ]
    .sort(
      (a, b) =>
        new Date(b.item.timestamp).getTime() -
        new Date(a.item.timestamp).getTime(),
    )
    .slice(0, limit);
}

/** The flat feed: the sidebar, the Overview panel and the re-fetch route. */
export async function getActivityItems(
  limit: number = ACTIVITY_LIMIT,
): Promise<ActivityItem[]> {
  return (await readActivityEntries(limit)).map(({ item }) => item);
}

/**
 * The same feed, correlated into groups (#984) for the Activity page.
 *
 * The window is read and cut exactly as getActivityItems reads it, then
 * grouped whole, so pagination counts groups and never splits one. `full`
 * says the window reached `limit`, which is when older activity exists that
 * the page does not show.
 */
export async function getActivityGroups(
  limit: number = ACTIVITY_FEED_MAX,
): Promise<{ groups: ActivityGroup[]; full: boolean }> {
  const entries = await readActivityEntries(limit);
  return {
    groups: groupActivity(entries, limit),
    full: entries.length >= limit,
  };
}

/**
 * How many feed items have been ingested since the developer last looked at
 * the Activity page — the one number the rail badges (#146).
 *
 * Counts ALL domain activity, including activity the developer initiated:
 * firing an order in the Test Lab produces a payment and a webhook, and both
 * belong in the feed and in the count. There is no actor tracking to filter
 * on, and "was this me" is not a question the feed answers.
 */
export async function getUnseenActivityCount(): Promise<number> {
  return countActivityIngestedSince(await getActivitySeenAt());
}
