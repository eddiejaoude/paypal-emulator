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

import { listOrders, listWebhookEvents, listSubscribers } from "@/lib/paypal";
import type { ActivityItem } from "@/types";

/** Max items shown in the sidebar feed. */
export const ACTIVITY_LIMIT = 6;

/**
 * Build the most-recent activity items across orders, received webhook events,
 * and subscribers. Reads through lib/paypal, so it transparently reflects
 * synced data when present and mock data otherwise.
 */
export async function getActivityItems(): Promise<ActivityItem[]> {
  // Errors propagate: a broken store should surface via error.tsx, not
  // silently render an empty (or sample) feed as if nothing were wrong.
  const [orders, webhookEvents, subscribers] = await Promise.all([
    listOrders(),
    listWebhookEvents(),
    listSubscribers(),
  ]);

  return [
    ...orders.map(
      (o): ActivityItem => ({
        id: `order-${o.id}`,
        label: o.id,
        sub: `${o.customer.split("@")[0]} · $${o.amount}`,
        href: "/dashboard/orders",
        timestamp: o.createdAt,
        dot:
          o.status === "COMPLETED"
            ? "bg-green-400"
            : o.status === "DECLINED"
              ? "bg-red-400"
              : o.status === "REFUNDED"
                ? "bg-amber-400"
                : o.status === "VOIDED"
                  ? "bg-zinc-500"
                  : o.status === "APPROVED"
                    ? "bg-sky-400"
                    : o.status === "AUTHORIZED"
                      ? "bg-indigo-400"
                      : "bg-amber-400",
      }),
    ),
    ...webhookEvents.map(
      (e): ActivityItem => ({
        id: `webhook-${e.id}`,
        label: e.type.split(".").slice(1).join(".").toLowerCase(),
        sub: e.resourceId,
        href: "/dashboard/webhooks",
        timestamp: e.timestamp,
        dot:
          e.status === "DELIVERED"
            ? "bg-blue-400"
            : e.status === "FAILED"
              ? "bg-red-400"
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
        dot:
          s.status === "ACTIVE"
            ? "bg-green-400"
            : s.status === "SUSPENDED"
              ? "bg-amber-400"
              : s.status === "CANCELLED"
                ? "bg-zinc-500"
                : "bg-amber-400",
      }),
    ),
  ]
    .sort(
      (a, b) =>
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
    )
    .slice(0, ACTIVITY_LIMIT);
}
