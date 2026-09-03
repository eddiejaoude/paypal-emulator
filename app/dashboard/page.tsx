import Link from "next/link";
import {
  getDashboardStats,
  listPayments,
  listWebhookEvents,
} from "@/lib/paypal";
import { StatCard } from "@/components/ui/stat-card";
import { Badge } from "@/components/ui/badge";
import { fmtCurrency, fmtDateTimeShort } from "@/lib/format";
import { NO_REAL_DELIVERIES } from "@/lib/webhook-health";
import { paypalIdFor } from "@/types";

// ─── Icons ───────────────────────────────────────────────────────────────────

function IconDollar() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M8 1v14M5 3.5h4.5a2.5 2.5 0 0 1 0 5H6a2.5 2.5 0 0 0 0 5H11"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}
function IconOrders() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect
        x="1"
        y="4"
        width="14"
        height="10"
        rx="2"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M5 4V3a3 3 0 0 1 6 0v1"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}
function IconSubs() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M14 8A6 6 0 1 1 8 2"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M8 2l2.5 2.5L8 7"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
function IconWebhook() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M8 1v4M8 11v4M1 8h4M11 8h4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <circle cx="8" cy="8" r="2.5" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

// ─── Page ────────────────────────────────────────────────────────────────────

/**
 * Rows in each of the two "recent" panels. Passed as the read limit, not
 * sliced off a full-table read: the store's own rule is that nothing loads a
 * whole table to slice it (see app/api/studio/search/route.ts).
 */
const RECENT_ROWS = 5;

export default async function OverviewPage() {
  const [stats, recentPayments, recentEvents] = await Promise.all([
    getDashboardStats(),
    listPayments(RECENT_ROWS),
    listWebhookEvents(RECENT_ROWS),
  ]);

  return (
    <div className="flex flex-col gap-8 p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Overview</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Your PayPal integration at a glance.
        </p>
      </div>

      {/* Stats — revenue is per currency; different currencies are never
          summed into one number. */}
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <StatCard
          label={
            stats.revenue.length > 1
              ? `Gross Revenue (${stats.revenue[0].currency})`
              : "Gross Revenue"
          }
          value={fmtCurrency(
            stats.revenue[0]?.gross ?? 0,
            stats.revenue[0]?.currency ?? "USD",
          )}
          sub={
            stats.revenue.length > 1
              ? `+ ${stats.revenue
                  .slice(1)
                  .map((r) => fmtCurrency(r.gross, r.currency))
                  .join(" + ")}`
              : stats.revenue[0] && stats.revenue[0].refunded > 0
                ? `${fmtCurrency(stats.revenue[0].refunded, stats.revenue[0].currency)} refunded`
                : "Captured payments, all time"
          }
          icon={<IconDollar />}
        />
        <StatCard
          label="Completed Payments"
          value={stats.completedPayments.toLocaleString()}
          sub="Currently captured"
          icon={<IconOrders />}
          href="/dashboard/payments"
        />
        <StatCard
          label="Active Subscriptions"
          value={stats.activeSubscriptions.toLocaleString()}
          sub="Across all plans"
          icon={<IconSubs />}
          href="/dashboard/subscriptions"
        />
        {/* Says what it measures: handler acceptance over real deliveries,
            not a 30-day window it never had. "—" rather than 0% when there
            is nothing real to measure — see lib/webhook-health. */}
        <StatCard
          label="Handler Acceptance"
          value={
            stats.webhookAcceptance.rate === null
              ? "—"
              : `${stats.webhookAcceptance.rate}%`
          }
          sub={
            stats.webhookAcceptance.rate === null
              ? NO_REAL_DELIVERIES
              : `Last ${stats.webhookAcceptance.measured} real ${
                  stats.webhookAcceptance.measured === 1
                    ? "delivery"
                    : "deliveries"
                }`
          }
          icon={<IconWebhook />}
          href="/dashboard/webhooks"
        />
      </div>

      {/* Two-column lower section */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        {/* Recent Payments */}
        <div className="rounded-lg border border-zinc-800 bg-zinc-900">
          <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
            <h2 className="text-sm font-medium text-zinc-50">
              Recent Payments
            </h2>
            <Link
              href="/dashboard/payments"
              className="text-xs text-zinc-400 transition-colors hover:text-zinc-300"
            >
              View all →
            </Link>
          </div>
          <ul className="divide-y divide-zinc-800">
            {recentPayments.length === 0 && (
              <li className="px-5 py-10 text-center">
                <p className="text-sm text-zinc-400">No payments yet.</p>
              </li>
            )}
            {recentPayments.map((payment) => (
              <li key={payment.id}>
                <Link
                  href={`/dashboard/payments/${encodeURIComponent(payment.id)}`}
                  className="flex items-center justify-between px-5 py-3.5 transition-colors hover:bg-zinc-800/40"
                  title={`Studio row ${payment.id}`}
                >
                  <div>
                    {/* PayPal's id — an order id, or a reporting row's
                        transaction_id. The row key is in the href. */}
                    <p className="font-mono text-xs font-medium text-zinc-300">
                      {paypalIdFor(payment)}
                    </p>
                    <p className="mt-0.5 text-xs text-zinc-400">
                      {payment.customer}
                    </p>
                  </div>
                  <div className="flex items-center gap-4">
                    <span className="font-mono text-sm font-medium text-zinc-200">
                      {fmtCurrency(payment.amount, payment.currency)}
                    </span>
                    <Badge status={payment.status} />
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        </div>

        {/* Recent Webhook Events */}
        <div className="rounded-lg border border-zinc-800 bg-zinc-900">
          <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
            <h2 className="text-sm font-medium text-zinc-50">Webhook Events</h2>
            <Link
              href="/dashboard/webhooks"
              className="text-xs text-zinc-400 transition-colors hover:text-zinc-300"
            >
              View all →
            </Link>
          </div>
          <ul className="divide-y divide-zinc-800">
            {recentEvents.length === 0 && (
              <li className="px-5 py-10 text-center">
                <p className="text-sm text-zinc-400">No events received yet.</p>
              </li>
            )}
            {recentEvents.map((event) => (
              <li key={event.id}>
                {/* Deep-link straight into this event's payload drawer */}
                <Link
                  href={`/dashboard/webhooks?event=${encodeURIComponent(event.id)}`}
                  className="flex items-center justify-between px-5 py-3.5 transition-colors hover:bg-zinc-800/40"
                >
                  <div>
                    <p className="font-mono text-xs font-medium text-zinc-300">
                      {event.type}
                    </p>
                    <p className="mt-0.5 font-mono text-xs text-zinc-400">
                      {event.resourceId}
                    </p>
                  </div>
                  <div className="flex items-center gap-4">
                    <span className="text-xs text-zinc-400">
                      {fmtDateTimeShort(event.timestamp)}
                    </span>
                    <Badge status={event.status} />
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
