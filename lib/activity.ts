/**
 * Activity feed — the single source of truth for the sidebar "Activity" list.
 *
 * One builder, three consumers:
 *   • app/dashboard/layout.tsx      — server render for first paint
 *   • app/api/studio/activity/route — client re-fetch after a sync / mock load
 *
 * Keeping the shaping logic here (rather than copy-pasted in each consumer)
 * means the feed can never drift between the server-rendered version and the
 * version the client re-fetches on a `paypal:synced` event.
 */

import { listPayments, listWebhookEvents, listSubscribers } from "@/lib/paypal";
import { SUBSCRIPTION_STATUS_PRESENTATION } from "@/lib/subscription-status";
import { paypalIdFor } from "@/types";
import type { ActivityItem } from "@/types";

/** Max items shown in the sidebar feed. */
export const ACTIVITY_LIMIT = 6;

/**
 * The feed's dot per subscription-status colour, so the sidebar agrees with
 * the customer timeline: an EXPIRED subscription reads as over, and one in a
 * status this build cannot read is not dressed up as merely pending.
 */
const SUBSCRIBER_DOT: Record<
  (typeof SUBSCRIPTION_STATUS_PRESENTATION)[keyof typeof SUBSCRIPTION_STATUS_PRESENTATION]["color"],
  string
> = {
  green: "bg-green-400",
  amber: "bg-amber-400",
  zinc: "bg-zinc-500",
  orange: "bg-orange-400",
};

/**
 * Build the most-recent activity items across payments (orders and reporting
 * transactions alike), received webhook events, and subscribers. Reads through
 * lib/paypal, so it transparently reflects synced data when present and sample
 * data otherwise.
 */
export async function getActivityItems(): Promise<ActivityItem[]> {
  // Errors propagate: a broken store should surface via error.tsx, not
  // silently render an empty (or sample) feed as if nothing were wrong.
  // Each read is capped at what the feed can show: the merge below keeps the
  // ACTIVITY_LIMIT newest items overall, and each source is already ordered
  // newest-first, so no source can contribute an item the cap would have
  // included had more been read.
  const [payments, webhookEvents, subscribers] = await Promise.all([
    listPayments(ACTIVITY_LIMIT),
    listWebhookEvents(ACTIVITY_LIMIT),
    listSubscribers(ACTIVITY_LIMIT),
  ]);

  return [
    ...payments.map(
      (p): ActivityItem => ({
        id: `payment-${p.id}`,
        // PayPal's id — an order id, or a reporting row's transaction_id.
        // The row key keys the feed item, but it is not what a developer
        // recognises at a glance.
        label: paypalIdFor(p),
        sub: `${p.customer.split("@")[0]} · $${p.amount}`,
        href: "/dashboard/payments",
        timestamp: p.createdAt,
        dot:
          p.status === "COMPLETED"
            ? "bg-green-400"
            : p.status === "DECLINED"
              ? "bg-red-400"
              : p.status === "REFUNDED"
                ? "bg-amber-400"
                : p.status === "VOIDED"
                  ? "bg-zinc-500"
                  : p.status === "APPROVED"
                    ? "bg-sky-400"
                    : p.status === "AUTHORIZED"
                      ? "bg-indigo-400"
                      : "bg-amber-400",
      }),
    ),
    ...webhookEvents.map(
      (e): ActivityItem => ({
        id: `webhook-${e.id}`,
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
        dot:
          e.status === "DELIVERED"
            ? "bg-blue-400"
            : e.status === "FAILED"
              ? "bg-red-400"
              : e.status === "BLOCKED"
                ? "bg-orange-400"
                : "bg-amber-400",
      }),
    ),
    ...subscribers.map(
      (s): ActivityItem => ({
        id: `sub-${s.id}`,
        label: s.email.split("@")[0],
        sub: s.planName,
        href: "/dashboard/subscriptions",
        timestamp: s.createdAt,
        dot: SUBSCRIBER_DOT[SUBSCRIPTION_STATUS_PRESENTATION[s.status].color],
      }),
    ),
  ]
    .sort(
      (a, b) =>
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
    )
    .slice(0, ACTIVITY_LIMIT);
}
