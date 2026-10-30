import Link from "next/link";
import {
  getBalanceCard,
  getDashboardStats,
  getPaymentDataScope,
  listPayments,
  listWebhookEvents,
  type BalanceCard as BalanceCardData,
} from "@/lib/paypal";
import { StatCard } from "@/components/ui/stat-card";
import { Badge } from "@/components/ui/badge";
import { FreshRow, FreshRowsProvider } from "@/components/dashboard/fresh-rows";
import { PaymentProvenanceChip } from "@/components/dashboard/payment-provenance";
import { SeededSampleChip } from "@/components/dashboard/webhooks/sample-chip";
import { ActivityIcon } from "@/components/layout/activity-icon";
import { ActivitySub } from "@/components/layout/activity-sub";
import { ACTIVITY_LIMIT, getActivityItems } from "@/lib/activity";
import { fmtCurrency, fmtDateTimeShort } from "@/lib/format";
import {
  acceptanceWindow,
  NO_ANSWER,
  NO_REAL_DELIVERIES,
} from "@/lib/webhook-health";
import { webhookEventHref } from "@/lib/webhook-event-href";
import { ACTIVITY_EMPTY_HINT } from "@/lib/sync-status";
import {
  METRIC_DEFINITIONS,
  currencyBreakdownLine,
  paymentScopeDetail,
  paymentScopeLabel,
  revenueSubtitle,
  revenueTooltip,
  type PaymentDataScope,
} from "@/lib/dashboard-metrics";
import type { CurrencyBreakdown } from "@/types";
import { customerLabelFor, isPaymentTransaction, paypalIdFor } from "@/types";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";
import { Card } from "@/components/ui/card";
import { FirstSessionCard } from "@/components/dashboard/first-session-card";
import { firstSessionForRender } from "@/lib/first-session";
import { CredentialTargetHint } from "@/components/dashboard/credential-target-hint";
import { credentialHintForRender } from "@/lib/credential-hint";

export const metadata: Metadata = { title: navLabel("overview") };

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

function IconWindow() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect
        x="2"
        y="3"
        width="12"
        height="11"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M2 6.5h12M5.5 2v2M10.5 2v2"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

// ─── Metric definitions ──────────────────────────────────────────────────────

/**
 * The disclosure that makes the four money definitions checkable: gross,
 * refunds, fees and net spelled out per currency with the arithmetic that
 * produced the number on screen, plus what period the rows cover.
 *
 * Every string comes from lib/dashboard-metrics — the same module the card
 * subtitles and tooltips use, so there is one definition per figure rather
 * than one per surface.
 */
function MetricDefinitions({
  revenue,
  scope,
}: {
  revenue: CurrencyBreakdown[];
  scope: PaymentDataScope;
}) {
  return (
    <details className="group text-xs">
      <summary className="cursor-pointer list-none text-zinc-400 underline decoration-dotted underline-offset-4 transition-colors hover:text-zinc-200">
        How these are calculated
      </summary>
      <div className="mt-3 space-y-3 rounded-lg border border-zinc-800 bg-zinc-900 p-4 text-zinc-400">
        <p>{paymentScopeDetail(scope)}</p>
        {revenue.length > 0 && (
          <ul className="space-y-1 font-mono text-[11px] text-zinc-300">
            {revenue.map((b) => (
              <li key={b.currency}>{currencyBreakdownLine(b)}</li>
            ))}
          </ul>
        )}
        <ul className="space-y-1.5">
          <li>{METRIC_DEFINITIONS.grossRevenue}</li>
          <li>{METRIC_DEFINITIONS.refunds}</li>
          <li>{METRIC_DEFINITIONS.fees}</li>
          <li>{METRIC_DEFINITIONS.net}</li>
          <li>{METRIC_DEFINITIONS.completedPayments}</li>
          {/* The concept the five definitions above each refer to, named
              once and carrying the link to the rows themselves — the same
              shape as the handler acceptance item below. */}
          <li>
            Observed payments: orders PayPal Emulator saw through its proxy, or
            fetched after a buyer approval, before PayPal&apos;s reporting API
            published them. They are listed on{" "}
            <Link
              href="/dashboard/payments"
              className="text-zinc-300 underline decoration-dotted underline-offset-2"
            >
              Payments
            </Link>{" "}
            and are not counted in the money figures here until PayPal reports
            them.
          </li>
          <li>{METRIC_DEFINITIONS.activeSubscriptions}</li>
          <li>
            {METRIC_DEFINITIONS.handlerAcceptance} See{" "}
            <Link
              href="/dashboard/webhooks"
              className="text-zinc-300 underline decoration-dotted underline-offset-2"
            >
              Webhooks
            </Link>{" "}
            for the deliveries behind it.
          </li>
        </ul>
      </div>
    </details>
  );
}

// ─── Page ────────────────────────────────────────────────────────────────────

/**
 * Rows in each of the two "recent" panels. Passed as the read limit, not
 * sliced off a full-table read: the store's own rule is that nothing loads a
 * whole table to slice it (see app/api/paypal-emulator/search/route.ts).
 */
const RECENT_ROWS = 5;

/**
 * The account's PayPal balance, per currency. Deliberately not a StatCard:
 * the four above are computed from PayPal Emulator's stored rows, and this one is an
 * answer from PayPal — including when the answer is "I cannot tell you",
 * which the card prints rather than swallowing into a zero.
 */
function BalanceCard({ balance }: { balance: BalanceCardData }) {
  return (
    <Card data-testid="balance-card">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-xs text-zinc-400">
          Account balance{" "}
          <span className="font-mono">GET /v1/reporting/balances</span>
        </p>
        {balance.offline && (
          <span className="rounded border border-violet-800/60 bg-violet-950/40 px-2 py-0.5 text-[10px] font-medium text-violet-300">
            emulator
          </span>
        )}
      </div>

      {balance.error ? (
        <p className="mt-2 text-xs text-amber-300">{balance.error}</p>
      ) : balance.balances.length === 0 ? (
        <p className="mt-2 text-xs text-zinc-400">
          PayPal reported no balances for this account.
        </p>
      ) : (
        <ul className="mt-2 flex flex-wrap gap-x-8 gap-y-3">
          {balance.balances.map((entry) => (
            <li key={entry.currency}>
              <p className="font-mono text-lg font-semibold text-zinc-100">
                {entry.total} {entry.currency}
                {entry.primary && (
                  <span className="ml-2 align-middle text-[10px] font-medium text-zinc-400">
                    primary
                  </span>
                )}
              </p>
              <p className="mt-0.5 text-xs text-zinc-400">
                {entry.available === null
                  ? "available not reported"
                  : `${entry.available} available`}
                {entry.withheld && entry.withheld !== "0.00"
                  ? ` · ${entry.withheld} withheld`
                  : ""}
              </p>
            </li>
          ))}
        </ul>
      )}

      <p className="mt-2 text-xs text-zinc-400">
        {balance.lastRefreshTime
          ? `PayPal last refreshed these at ${fmtDateTimeShort(balance.lastRefreshTime)}. Balances can lag up to three hours.`
          : "Balances can lag up to three hours behind real time."}
      </p>
    </Card>
  );
}

export default async function OverviewPage() {
  // One wave, no waterfall. getActivityItems merges the same three sources
  // the two panels beside it draw from, capped at its own limit rather than
  // this one, so it is a second bounded read of a handful of rows and not a
  // second scan.
  const [
    stats,
    scope,
    recentPayments,
    recentEvents,
    balance,
    activity,
    firstSession,
    credentialHint,
  ] = await Promise.all([
    getDashboardStats(),
    getPaymentDataScope(),
    listPayments(RECENT_ROWS),
    listWebhookEvents(RECENT_ROWS),
    getBalanceCard(),
    getActivityItems(ACTIVITY_LIMIT),
    firstSessionForRender(),
    credentialHintForRender(),
  ]);

  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Overview</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Your PayPal integration at a glance.
        </p>
      </div>

      {/* The app's credentials and the API target disagree (#1192). Above
          the first-session card: it explains why the app's calls are going
          somewhere other than where the developer thinks. */}
      {credentialHint && <CredentialTargetHint hint={credentialHint} />}

      {/* What is left to do on this install, until it is dismissed (#1027).
          Above the figures because it is the page's first instruction; the
          journey recorder it links to is where the full loop is proven. */}
      {firstSession && <FirstSessionCard steps={firstSession} />}

      {/* What the money figures cover, stated once for all of them. The
          cards themselves never claim a period: this line is derived from
          the same `sync_days` + `sync_meta` the rows came from, which is
          how a card stopped reading "all time" over a table every sync
          replaces (#4). */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p
          className="inline-flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300"
          title={paymentScopeDetail(scope)}
        >
          <IconWindow />
          <span>Revenue &amp; payments: {paymentScopeLabel(scope)}</span>
        </p>
        <MetricDefinitions revenue={stats.revenue} scope={scope} />
      </div>

      {/* Account balance — GET /v1/reporting/balances, which is the ONLY
          figure on this page that comes from PayPal rather than from the
          rows PayPal Emulator stored: revenue is what PayPal Emulator has synced, a balance is
          what the account holds right now. */}
      <BalanceCard balance={balance} />

      {/* Stats — revenue is per currency; different currencies are never
          summed into one number. */}
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <StatCard
          label={
            stats.revenue.length > 1
              ? `Gross Revenue (${stats.revenue[0]?.currency ?? "USD"})`
              : "Gross Revenue"
          }
          value={fmtCurrency(
            stats.revenue[0]?.gross ?? 0,
            stats.revenue[0]?.currency ?? "USD",
          )}
          sub={revenueSubtitle(stats.revenue)}
          definition={revenueTooltip(stats.revenue, scope)}
          icon={<IconDollar />}
        />
        <StatCard
          label="Completed Payments"
          value={stats.completedPayments.toLocaleString()}
          sub="Status COMPLETED right now"
          definition={METRIC_DEFINITIONS.completedPayments}
          icon={<IconOrders />}
          href="/dashboard/payments"
        />
        {/* Subscribers come from BILLING.SUBSCRIPTION.* deliveries, a table
            no sync replaces — so this one IS all time, and says which. */}
        <StatCard
          label="Active Subscriptions"
          value={stats.activeSubscriptions.toLocaleString()}
          sub="All plans · all time"
          definition={METRIC_DEFINITIONS.activeSubscriptions}
          icon={<IconSubs />}
          href="/dashboard/subscriptions"
        />
        {/* Says what it measures: handler acceptance over real deliveries,
            not a 30-day window it never had. "Not measured" rather than 0%
            when there is nothing real to measure — see lib/webhook-health —
            and a word rather than a lone dash, which reads as nothing at all
            to assistive tech (#578). The Handler Coverage strip on the
            Webhooks page uses the same phrase for the same idea; it stays
            short so this 2xl figure fits on one line. Forwards nothing
            answered read "No answer", never 0% (#1181), worded by the same
            acceptanceWindow the Webhooks feed uses. */}
        <StatCard
          label="Handler Acceptance"
          value={
            stats.webhookAcceptance.rate !== null
              ? `${stats.webhookAcceptance.rate}%`
              : stats.webhookAcceptance.noAnswer > 0
                ? NO_ANSWER
                : "Not measured"
          }
          sub={
            stats.webhookAcceptance.rate === null &&
            stats.webhookAcceptance.noAnswer === 0
              ? NO_REAL_DELIVERIES
              : `Last ${acceptanceWindow(stats.webhookAcceptance)}`
          }
          definition={METRIC_DEFINITIONS.handlerAcceptance}
          icon={<IconWebhook />}
          href="/dashboard/webhooks"
        />
      </div>

      {/* Three panels: what was paid, what PayPal sent, and what PayPal Emulator
          ingested from either. Three across from xl, two below that, with
          activity wrapping under them. xl's narrowest panel (1280 px) is the
          tightest the payments row ever gets on a desktop, which is why that
          row is two lines rather than one (#1071). The webhook and activity
          rows still have the one-line shape that row had, and cut an event
          type at the same widths (#1114). */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 xl:grid-cols-3">
        {/* Recent Payments. The three panels below carry the same hook the
            stat cards do, so a suite selects one by the name on screen
            rather than by where it sits in the DOM. */}
        <div
          data-testid="overview-panel"
          data-label="Recent Payments"
          className="rounded-lg border border-zinc-800 bg-zinc-900"
        >
          <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
            <h2 className="text-sm font-medium text-zinc-50">
              Recent Payments
            </h2>
            <Link
              href="/dashboard/payments"
              className="text-xs text-zinc-400 transition-colors hover:text-zinc-300"
            >
              View all payments <span aria-hidden="true">→</span>
            </Link>
          </div>
          <FreshRowsProvider>
            <ul className="divide-y divide-zinc-800">
              {recentPayments.length === 0 && (
                <li className="px-5 py-10 text-center">
                  <p className="text-sm text-zinc-400">No payments yet.</p>
                </li>
              )}
              {recentPayments.map((payment) => (
                <FreshRow key={payment.id} id={payment.id}>
                  {/* Two lines with their own split: the id shares its line
                      with the figure alone, and the customer shares the
                      second with the mark and status. On one line all four
                      came out of the id's width, so the proxied mark cut it
                      to `OR…` at 1280 px (#1071). A grid rather than two flex
                      rows so the DOM, and the name a screen reader reads,
                      keeps the id with its customer straight after it. The
                      customer keeps at least 4rem; past that the mark and
                      status wrap under each other instead of cutting it.
                      The title is the Payments table's (payments-client.tsx):
                      an order's row key IS its order id, so naming the row
                      key as well would read the same id a third time. */}
                  <Link
                    href={`/dashboard/payments/${encodeURIComponent(payment.id)}`}
                    className="grid grid-cols-[minmax(4rem,1fr)_auto_auto] items-center gap-x-3 gap-y-0.5 px-5 py-3.5 transition-colors duration-150 hover:bg-zinc-800/40 focus-visible:bg-zinc-800/40 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500 motion-reduce:transition-none"
                    title={
                      isPaymentTransaction(payment)
                        ? `PayPal transaction_id ${payment.transactionId} · PayPal Emulator row ${payment.id}`
                        : payment.id
                    }
                  >
                    {/* PayPal's id — an order id, or a reporting row's
                        transaction_id. The row key is in the href. */}
                    <p className="col-span-2 col-start-1 row-start-1 min-w-0 truncate font-mono text-xs font-medium text-zinc-300">
                      {paypalIdFor(payment)}
                    </p>
                    <p className="col-start-1 row-start-2 min-w-0 truncate text-xs text-zinc-400">
                      {customerLabelFor(payment)}
                    </p>
                    <span className="col-start-3 row-start-1 justify-self-end font-mono text-sm font-medium text-zinc-200">
                      {fmtCurrency(payment.amount, payment.currency)}
                    </span>
                    <div className="col-span-2 col-start-2 row-start-2 flex flex-wrap items-center justify-end gap-1.5">
                      {/* The same mark the Payments table and the customer
                          profile carry. Without it this panel is the one
                          place an observation reads as settled money, and it
                          sits directly under the figures that exclude it. */}
                      <PaymentProvenanceChip source={payment.source} />
                      <Badge status={payment.status} />
                    </div>
                  </Link>
                </FreshRow>
              ))}
            </ul>
          </FreshRowsProvider>
        </div>

        {/* Recent Webhook Events */}
        <div
          data-testid="overview-panel"
          data-label="Webhook Events"
          className="rounded-lg border border-zinc-800 bg-zinc-900"
        >
          <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
            <h2 className="text-sm font-medium text-zinc-50">Webhook Events</h2>
            <Link
              href="/dashboard/webhooks"
              className="text-xs text-zinc-400 transition-colors hover:text-zinc-300"
            >
              View all webhook events <span aria-hidden="true">→</span>
            </Link>
          </div>
          <FreshRowsProvider>
            <ul className="divide-y divide-zinc-800">
              {recentEvents.length === 0 && (
                <li className="px-5 py-10 text-center">
                  <p className="text-sm text-zinc-400">
                    No events received yet.
                  </p>
                </li>
              )}
              {recentEvents.map((event) => (
                <FreshRow key={event.id} id={event.id}>
                  {/* Deep-link straight into this event's payload drawer */}
                  <Link
                    href={webhookEventHref(event.id)}
                    className="flex items-center justify-between gap-3 px-5 py-3.5 transition-colors duration-150 hover:bg-zinc-800/40 focus-visible:bg-zinc-800/40 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500 motion-reduce:transition-none"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-mono text-xs font-medium text-zinc-300">
                        {event.type}
                      </p>
                      <p className="mt-0.5 truncate font-mono text-xs text-zinc-400">
                        {event.resourceId}
                      </p>
                      {/* The Webhooks feed's marker: offline these rows are
                          the seed, and without it a fixture reads as a
                          delivery your handler took. On a line of its own,
                          so it costs the row height rather than the width
                          the event type and resource id need. */}
                      <SeededSampleChip event={event} className="mt-1" />
                    </div>
                    <div className="flex flex-shrink-0 items-center gap-4">
                      <span className="text-xs text-zinc-400">
                        {fmtDateTimeShort(event.timestamp)}
                      </span>
                      <Badge status={event.status} />
                    </div>
                  </Link>
                </FreshRow>
              ))}
            </ul>
          </FreshRowsProvider>
        </div>

        {/* Latest activity */}
        <div
          data-testid="overview-panel"
          data-label="Activity"
          className="rounded-lg border border-zinc-800 bg-zinc-900"
        >
          <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
            <h2 className="text-sm font-medium text-zinc-50">Activity</h2>
            <Link
              href="/dashboard/activity"
              className="text-xs text-zinc-400 transition-colors hover:text-zinc-300"
            >
              View all activity <span aria-hidden="true">→</span>
            </Link>
          </div>
          <FreshRowsProvider>
            <ul className="divide-y divide-zinc-800">
              {activity.length === 0 && (
                <li className="px-5 py-10 text-center">
                  <p className="text-sm text-zinc-400">No activity yet.</p>
                  {/* The same first step the Activity page names, from the one
                      constant both read: the panel used to name the gap and
                      leave the reader to guess the way out of it, and two
                      surfaces rendering one empty state must not describe it
                      differently. */}
                  <p className="mt-1 text-xs text-zinc-400">
                    {ACTIVITY_EMPTY_HINT}
                  </p>
                </li>
              )}
              {activity.map((item) => (
                <FreshRow key={item.id} id={item.id}>
                  <Link
                    href={item.href}
                    className="flex items-center justify-between gap-3 px-5 py-3.5 transition-colors duration-150 hover:bg-zinc-800/40 focus-visible:bg-zinc-800/40 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500 motion-reduce:transition-none"
                    title={item.title}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <ActivityIcon kind={item.kind} status={item.status} />
                      <div className="min-w-0">
                        <p className="truncate font-mono text-xs font-medium text-zinc-300">
                          {item.label}
                        </p>
                        <ActivitySub
                          item={item}
                          className="mt-0.5 text-xs text-zinc-400"
                        />
                      </div>
                    </div>
                    {/* The instant, never "3m ago": this panel is server
                        rendered, and reading the clock here is a hydration
                        mismatch on every dashboard load (#24). The rail's
                        feed can say "3m ago" because it renders after
                        hydration. */}
                    <time
                      dateTime={item.timestamp}
                      className="flex-shrink-0 text-xs text-zinc-400"
                    >
                      {fmtDateTimeShort(item.timestamp)}
                    </time>
                  </Link>
                </FreshRow>
              ))}
            </ul>
          </FreshRowsProvider>
        </div>
      </div>
    </div>
  );
}
