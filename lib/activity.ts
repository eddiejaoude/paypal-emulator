/**
 * Activity feed — the single source of truth for the sidebar "Activity" list
 * and the /dashboard/activity page.
 *
 * One builder, four consumers:
 *   • app/dashboard/layout.tsx      — server render for first paint
 *   • app/dashboard/activity/page   — the full, paginated feed
 *   • app/api/studio/activity/route — client re-fetch after a sync / mock load
 *
 * Keeping the shaping logic here (rather than copy-pasted in each consumer)
 * means the feed can never drift between the server-rendered version, the
 * version the client re-fetches on a `paypal:synced` event, and the page: the
 * page asks the same function for more rows, never for different ones.
 */

import {
  countActivityIngestedSince,
  getActivitySeenAt,
} from "@/lib/activity-store";
import { listPayments, listWebhookEvents, listSubscribers } from "@/lib/paypal";
import { SUBSCRIPTION_STATUS_PRESENTATION } from "@/lib/subscription-status";
import { paypalIdFor } from "@/types";
import type { ActivityItem, ActivityStatus } from "@/types";

/** Max items shown in the sidebar feed. */
export const ACTIVITY_LIMIT = 6;

/** Rows per page on the Activity page. */
export const ACTIVITY_PAGE_SIZE = 25;

/**
 * How much history the Activity page pages through.
 *
 * The feed merges three sources that each keep their own full history on
 * their own page, so this is a recent-activity view, not an archive: a cap
 * keeps one render bounded (three capped reads, not three table scans) and
 * the page says so beside the pager. Payments, Webhooks and Subscriptions
 * remain the places where everything is.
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
 * Build the most-recent activity items across payments (orders and reporting
 * transactions alike), received webhook events, and subscribers. Reads through
 * lib/paypal, so it transparently reflects synced data when present and sample
 * data otherwise.
 *
 * `limit` is the number of items the CALLER can show — the sidebar's six, or
 * the page's window. Each source is read to that same cap and the merge keeps
 * the newest `limit` overall, so no source can contribute an item the cap
 * would have included had more been read.
 */
export async function getActivityItems(
  limit: number = ACTIVITY_LIMIT,
): Promise<ActivityItem[]> {
  // Errors propagate: a broken store should surface via error.tsx, not
  // silently render an empty (or sample) feed as if nothing were wrong.
  const [payments, webhookEvents, subscribers] = await Promise.all([
    listPayments(limit),
    listWebhookEvents(limit),
    listSubscribers(limit),
  ]);

  return [
    ...payments.map(
      (p): ActivityItem => ({
        id: `payment-${p.id}`,
        kind: "payment",
        // PayPal's id — an order id, or a reporting row's transaction_id.
        // The row key keys the feed item, but it is not what a developer
        // recognises at a glance.
        label: paypalIdFor(p),
        sub: `${p.customer.split("@")[0]} · $${p.amount}`,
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
      }),
    ),
    ...webhookEvents.map(
      (e): ActivityItem => ({
        id: `webhook-${e.id}`,
        kind: "webhook",
        label: e.type.split(".").slice(1).join(".").toLowerCase(),
        // A refused delivery says so in the feed rather than sitting in the
        // amber "pending" pile, where it would read as "still on its way".
        sub:
          e.status === "BLOCKED" ? `blocked · ${e.resourceId}` : e.resourceId,
        title:
          e.status === "BLOCKED"
            ? "Studio refused to forward this delivery — its signature did not verify. It was never sent to your app."
            : undefined,
        href: "/dashboard/webhooks",
        timestamp: e.timestamp,
        status:
          e.status === "DELIVERED"
            ? "ok"
            : e.status === "FAILED"
              ? "failed"
              : e.status === "BLOCKED"
                ? "blocked"
                : "pending",
      }),
    ),
    ...subscribers.map(
      (s): ActivityItem => ({
        id: `sub-${s.id}`,
        kind: "subscriber",
        label: s.email.split("@")[0] ?? s.email,
        sub: s.planName,
        href: "/dashboard/subscriptions",
        timestamp: s.createdAt,
        status:
          SUBSCRIBER_STATUS[SUBSCRIPTION_STATUS_PRESENTATION[s.status].color],
      }),
    ),
  ]
    .sort(
      (a, b) =>
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
    )
    .slice(0, limit);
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
