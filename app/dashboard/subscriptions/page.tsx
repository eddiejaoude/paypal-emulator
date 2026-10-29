import Link from "next/link";
import { redirect } from "next/navigation";
import {
  findSubscriberPage,
  listPlans,
  listSubscribersPage,
} from "@/lib/paypal";
import { countActiveSubscribersByPlan } from "@/lib/sync-store";
import { isOffline } from "@/lib/env";
import { SubscriberActions } from "@/components/dashboard/subscriber-actions";
import { SubscriberPriceCell } from "@/components/dashboard/subscriber-price";
import { PlanPrice } from "@/components/dashboard/plan-price";
import { Badge } from "@/components/ui/badge";
import { fmtCurrency } from "@/lib/format";
import { EmptyRow, EmptyPanel } from "@/components/ui/empty-state";
import { Explanation } from "@/components/ui/explanation";
import { Pagination } from "@/components/ui/pagination";
import { ScrollToFragment } from "@/components/ui/scroll-to-fragment";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";
import { SectionLabel } from "@/components/ui/section-label";
import { nextBillingLabel, nextBillingTime } from "@/lib/subscription-status";
import { subscriberRowHref } from "@/lib/subscriber-href";
import { firstParam } from "@/lib/search-params";
import { simulatedBillingDays } from "@/lib/emulator/sales";
import { nowIso } from "@/lib/now";

export const metadata: Metadata = { title: navLabel("subscriptions") };

/**
 * The calendar day (yyyy-mm-dd, UTC) a stored date falls on, or undefined
 * when nothing is stored: the day Advance to date… can first bill by.
 */
function chargeDay(stored: string | undefined): string | undefined {
  const time = nextBillingTime(stored);
  return time === null ? undefined : new Date(time).toISOString().slice(0, 10);
}

function intervalLabel(interval: string, count: number) {
  if (count === 1) return `/ ${interval.toLowerCase()}`;
  return `/ ${count} ${interval.toLowerCase()}s`;
}

/**
 * How far Advance to date… has billed a subscription ahead of the real
 * calendar: the date its latest sale is dated, beside the next billing date,
 * with the real date in the explanation. Nothing when it has not been
 * advanced past today.
 */
function SimulatedToChip({
  day,
  today,
}: {
  day: string | undefined;
  today: string;
}) {
  if (!day) return null;
  const sentence = `Billing for this subscription has been simulated up to ${day}. Real date: ${today}.`;
  return (
    // Free to wrap: a chip held on one line widened the Next billing column
    // by half again and squeezed every other column into more lines.
    <Explanation
      wrapperClassName="mt-1 flex"
      className="border border-violet-900/60 bg-violet-950/40 px-1.5 py-0.5 text-left text-[10px] font-medium text-violet-400"
      explanation={sentence}
      accessibleName={`Simulated to ${day}. ${sentence}`}
      align="start"
    >
      Simulated to {day}
    </Explanation>
  );
}

/**
 * Subscriber rows per page. The per-plan counts and the pager's total come
 * from SQL aggregates, so this bounds what is RENDERED without making any
 * figure on the page depend on it.
 */
const PAGE_SIZE = 100;

export default async function SubscriptionsPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; subscription?: string | string[] }>;
}) {
  const { page: pageParam, subscription: rawSubscription } = await searchParams;
  // A repeated ?subscription= arrives as an array, which a SQL bind rejects
  // (found in review): firstParam keeps one bounded value.
  const subscription = firstParam(rawSubscription);

  // ?subscription=<id> is a link to one subscriber (subscriberHref): open the
  // page that holds its row and land on it, wherever the list has moved it.
  // An id the list does not hold falls through to the requested page, as the
  // bare fragment always did.
  if (subscription) {
    const holding = await findSubscriberPage(subscription, PAGE_SIZE);
    if (holding !== null) redirect(subscriberRowHref(subscription, holding));
  }

  const requestedPage = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);

  const [plans, { subscribers, total, page }, activeByPlan, offline] =
    await Promise.all([
      listPlans(),
      // Clamped to the last page by the read itself, which is the only place
      // the total is known before the rows are.
      listSubscribersPage(requestedPage, PAGE_SIZE),
      // Live per-plan counts from the subscribers table — PayPal's plans API
      // has no subscriber count (sync stores 0), so plan.subscribers can't be
      // trusted. Counted in SQL, over every row, not just the listed ones.
      countActiveSubscribersByPlan(),
      isOffline(),
    ]);

  const activePlans = plans.filter((p) => p.status === "ACTIVE");
  const inactivePlans = plans.filter((p) => p.status === "INACTIVE");
  // How far Advance to date… has billed each row ahead of today, from the
  // sales ledger for the whole page in one query, so the chip names the date
  // GET …/transactions reports. Empty against real PayPal.
  const today = nowIso().slice(0, 10);
  const simulatedTo = await simulatedBillingDays(
    subscribers.map((sub) => sub.id),
    today,
  );

  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      {/* A subscriber link (subscriberRowHref) ends on `#<id>`. Opened as a
          document, the streamed redirect lands at the top without this
          (#716). */}
      <ScrollToFragment />
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold text-zinc-50">Subscriptions</h1>
          <p className="mt-1 text-sm text-zinc-400">
            Billing plans and active subscribers.
          </p>
        </div>
        <Link
          href="/dashboard/catalog"
          className="self-start flex-shrink-0 rounded-md border border-zinc-700 bg-zinc-800 px-4 py-2 text-sm text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-700 hover:text-zinc-50"
          title="Define and apply plans as code on the Catalog page"
        >
          Manage plans →
        </Link>
      </div>

      {/* Plans */}
      <section>
        <SectionLabel className="mb-3">Billing Plans</SectionLabel>
        {plans.length === 0 && (
          <EmptyPanel
            message="No billing plans yet."
            hint="Create plans in the PayPal dashboard and sync, or load sample data to explore."
          />
        )}
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {activePlans.map((plan) => (
            <div
              key={plan.id}
              className="rounded-lg border border-zinc-800 bg-zinc-900 p-5 transition-colors hover:border-zinc-700"
            >
              <div className="flex items-start justify-between">
                <div>
                  <p className="font-medium text-zinc-100">{plan.name}</p>
                  <p className="mt-0.5 text-xs text-zinc-400">
                    {plan.description}
                  </p>
                </div>
                <Badge status={plan.status} />
              </div>

              <div className="mt-4 flex items-baseline gap-1">
                <PlanPrice
                  price={plan.price}
                  className="text-2xl font-semibold text-zinc-50"
                />
                <span className="text-sm text-zinc-400">
                  {intervalLabel(plan.interval, plan.intervalCount)}
                </span>
              </div>

              <div className="mt-4 flex items-center justify-between border-t border-zinc-800 pt-4">
                <p className="text-xs text-zinc-400">
                  <span className="font-mono font-medium text-zinc-300">
                    {(activeByPlan[plan.id] ?? 0).toLocaleString()}
                  </span>{" "}
                  active subscriber
                  {(activeByPlan[plan.id] ?? 0) !== 1 ? "s" : ""}
                </p>
                <p className="font-mono text-xs text-zinc-400">{plan.id}</p>
              </div>
            </div>
          ))}

          {inactivePlans.map((plan) => (
            <div
              key={plan.id}
              // No opacity: a 50% layer over already-muted text lands every
              // line of this card between 2.3:1 and 2.6:1, which is text
              // nobody can read (axe: color-contrast). The card is
              // de-emphasised by what it says instead — muted zinc-400 copy
              // where an active plan is zinc-50, its status on the badge, and
              // no subscriber count.
              className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-5"
            >
              <div className="flex items-start justify-between">
                <p className="font-medium text-zinc-400">{plan.name}</p>
                <Badge status={plan.status} />
              </div>
              <p className="mt-1 text-xs text-zinc-400">{plan.description}</p>
              <div className="mt-4 flex items-baseline gap-1">
                <PlanPrice
                  price={plan.price}
                  className="text-2xl font-semibold text-zinc-400"
                />
                <span className="text-sm text-zinc-400">
                  {intervalLabel(plan.interval, plan.intervalCount)}
                </span>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Subscribers */}
      <section>
        <SectionLabel className="mb-3">Subscribers</SectionLabel>
        <div className="rounded-lg border border-zinc-800 bg-zinc-900">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[44rem] text-sm">
              <thead>
                <tr className="border-b border-zinc-800">
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Subscription ID
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Email
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Plan
                  </th>
                  <th className="px-5 py-3.5 text-right font-medium text-zinc-400">
                    Amount
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Status
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Next billing
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800">
                {subscribers.length === 0 && (
                  <EmptyRow
                    colSpan={7}
                    message="No subscribers yet."
                    hint="Subscribers appear here in real time as subscription webhook events arrive."
                  />
                )}
                {subscribers.map((sub) => (
                  <tr
                    key={sub.id}
                    id={sub.id}
                    className="transition-colors hover:bg-zinc-800/40 scroll-mt-16"
                  >
                    <td className="px-5 py-4">
                      <span className="font-mono text-xs font-medium text-zinc-300">
                        {sub.id}
                      </span>
                    </td>
                    <td className="px-5 py-4">
                      <Link
                        href={`/dashboard/customers/${encodeURIComponent(sub.email)}`}
                        className="text-zinc-400 hover:text-blue-400 transition-colors"
                      >
                        {sub.email}
                      </Link>
                    </td>
                    <td className="px-5 py-4 text-xs text-zinc-400">
                      {sub.planName}
                    </td>
                    <SubscriberPriceCell price={sub.price} />
                    <td className="px-5 py-4">
                      <Badge status={sub.status} />
                      {sub.trialEndsAt && sub.status === "ACTIVE" && (
                        <Explanation
                          wrapperClassName="ml-2"
                          className="border border-violet-900/60 bg-violet-950/40 px-1.5 py-0.5 text-[10px] font-medium text-violet-400"
                          explanation={`Free trial: first charge on ${sub.trialEndsAt}`}
                        >
                          TRIAL until {sub.trialEndsAt}
                        </Explanation>
                      )}
                      {/* Why, not just what: PayPal requires a reason on
                          suspend and cancel, and the status alone never says
                          which of them applies to this subscriber. */}
                      {sub.statusReason && (
                        <p
                          className="mt-1 max-w-[16rem] truncate text-[11px] text-zinc-400"
                          title={sub.statusReason}
                        >
                          {sub.statusReason}
                        </p>
                      )}
                      {!!sub.outstandingBalance && (
                        <Explanation
                          wrapperClassName="mt-1 flex"
                          className="text-[11px] font-medium text-amber-400"
                          explanation="Unpaid balance a failed cycle left behind. POST /v1/billing/subscriptions/{id}/capture collects it."
                        >
                          {/* The balance borrows the subscription's currency,
                              so with no stated price there is no currency to
                              print it in, and no figure is shown. */}
                          {sub.price
                            ? `${fmtCurrency(sub.outstandingBalance, sub.price.currency)} outstanding`
                            : "Outstanding balance, currency unknown"}
                        </Explanation>
                      )}
                    </td>
                    <td className="px-5 py-4 text-xs text-zinc-400">
                      {nextBillingLabel(sub.nextBillingDate, sub.status)}
                      <SimulatedToChip
                        day={simulatedTo.get(sub.id)}
                        today={today}
                      />
                    </td>
                    <td className="px-5 py-4">
                      <SubscriberActions
                        subscriptionId={sub.id}
                        status={sub.status}
                        planId={sub.planId}
                        inTrial={!!sub.trialEndsAt && sub.status === "ACTIVE"}
                        plans={activePlans.map((p) => ({
                          id: p.id,
                          name: p.name,
                          price: p.price,
                        }))}
                        offline={offline}
                        nextChargeDate={chargeDay(
                          sub.trialEndsAt || sub.nextBillingDate,
                        )}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="border-t border-zinc-800 px-5 py-3">
            <p className="text-xs text-zinc-400">
              {offline
                ? "Renew / fail-payment are offline simulations. Suspend, reactivate and cancel fire the same webhooks real PayPal sends"
                : "Suspend, reactivate and cancel call the real Subscriptions API"}
            </p>
          </div>
          <Pagination
            page={page}
            pageSize={PAGE_SIZE}
            total={total}
            basePath="/dashboard/subscriptions"
            label="subscribers"
          />
        </div>
      </section>
    </div>
  );
}
