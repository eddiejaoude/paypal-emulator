import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  getSubscriber,
  getSubscriptionTimeline,
  listPlans,
} from "@/lib/paypal";
import {
  countApiLogsForResource,
  getApiLogSummariesForResource,
} from "@/lib/api-log-store";
import {
  getSubscriptionTransactions,
  SUBSCRIPTION_TRANSACTIONS_OPERATION,
  type SubscriptionTransactionRow,
} from "@/lib/subscription-resource";
import { RESOURCE_READS, type AnswerSource } from "@/lib/resource-json";
import { simulatedBillingDays } from "@/lib/emulator/sales";
import { isOffline } from "@/lib/env";
import { nowIso } from "@/lib/now";
import { selectedTab, tabLinks } from "@/lib/object-tabs";
import { apiLogFilterHref } from "@/lib/request-filters";
import { nextBillingLabel, nextChargeDay } from "@/lib/subscription-status";
import { fmtCurrency, fmtDate, fmtDateTimeMedium } from "@/lib/format";
import type { Money } from "@/lib/money";
import { SubscriberActions } from "@/components/dashboard/subscriber-actions";
import { SimulatedToChip } from "@/components/dashboard/simulated-to-chip";
import { EventTimeline } from "@/components/dashboard/event-timeline";
import { AnswerSourceLine } from "@/components/dashboard/answer-source-line";
import { OpenInExplorer } from "@/components/dashboard/open-in-explorer";
import { RecordedCalls } from "@/components/dashboard/recorded-calls";
import { ResourceJsonTab } from "@/components/dashboard/resource-json-tab";
import { Badge } from "@/components/ui/badge";
import { CopyButton } from "@/components/ui/copy-button";
import { EmptyPanel } from "@/components/ui/empty-state";
import { MoneyCell } from "@/components/ui/money-cell";
import { SectionLabel } from "@/components/ui/section-label";
import { UrlTabs } from "@/components/ui/url-tabs";
import type { BillingPlan, Subscriber } from "@/types";

interface PageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string | string[] }>;
}

/**
 * Recorded calls listed under the timeline. A bound, not a page: the whole
 * set is one link away on the Requests page, which paginates it (the payment
 * page's rule).
 */
const CORRELATED_CALLS_SHOWN = 5;

/**
 * Tab order, left to right (lib/object-tabs.ts). No Logs or Events tab: the
 * Overview already lists this subscription's calls and deliveries.
 */
const SUBSCRIPTION_TABS = ["overview", "json"] as const;

/**
 * The route id names the subscription, so the tab can say which one without
 * a read of its own (#7): three subscriptions open in three tabs otherwise
 * read "Subscriptions" three times.
 */
export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { id } = await params;
  return { title: `Subscription ${id}` };
}

/**
 * One subscription's story on one page (#1218): what it is now, what
 * happened to it (its state changes and the deliveries that announced them),
 * what it was billed, which of the app's calls named it, and the JSON the
 * app receives for it. The developer used to assemble the same story from
 * Subscriptions, Webhooks and API Requests side by side, matching ids by eye.
 *
 * The Simulate, Suspend and Cancel controls are the list row's own
 * SubscriberActions, so an action here behaves exactly as it does there. Its
 * Server Actions revalidate the dashboard layout, which re-renders this page
 * in place, so a renewal's delivery and sale appear without leaving it.
 */
export default async function SubscriptionDetailPage({
  params,
  searchParams,
}: PageProps) {
  const [{ id }, { tab: rawTab }] = await Promise.all([params, searchParams]);
  const subscriber = await getSubscriber(id);
  // A sync, a sample reload or a mode switch can remove a subscription, and
  // an id can simply be wrong. Either way the not-found page names the id
  // and links back to the list (not-found.tsx beside this file).
  if (!subscriber) notFound();

  const tab = selectedTab(rawTab, SUBSCRIPTION_TABS);
  const today = nowIso().slice(0, 10);
  const [offline, plans, simulatedTo] = await Promise.all([
    isOffline(),
    listPlans(),
    simulatedBillingDays([subscriber.id], today),
  ]);
  const href = `/dashboard/subscriptions/${encodeURIComponent(subscriber.id)}`;

  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      {/* Breadcrumb */}
      <div className="flex items-center gap-2 text-xs text-zinc-400">
        <Link
          href="/dashboard/subscriptions"
          className="transition-colors hover:text-zinc-200"
        >
          Subscriptions
        </Link>
        <span aria-hidden="true">/</span>
        <span className="font-mono break-all">{subscriber.id}</span>
      </div>

      <SubscriptionHeader
        subscriber={subscriber}
        offline={offline}
        plans={plans
          .filter((p) => p.status === "ACTIVE")
          .map((p) => ({ id: p.id, name: p.name, price: p.price }))}
        simulatedTo={simulatedTo.get(subscriber.id)}
        today={today}
      />

      <div className="flex flex-col gap-6">
        <UrlTabs
          label="Subscription views"
          idPrefix="subscription"
          tabs={tabLinks(href, SUBSCRIPTION_TABS)}
          selected={tab}
          panelClassName="flex flex-col gap-8"
        >
          {tab === "json" ? (
            <ResourceJsonTab
              read={RESOURCE_READS.subscription}
              id={subscriber.id}
              offline={offline}
            />
          ) : (
            <Overview subscriber={subscriber} offline={offline} />
          )}
        </UrlTabs>
      </div>
    </div>
  );
}

// ─── Header ───────────────────────────────────────────────────────────────────

/** A `<dt>`/`<dd>` pair in the header's summary. */
function Fact({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] uppercase tracking-wide text-zinc-400">
        {term}
      </dt>
      <dd className="mt-1 text-sm text-zinc-200">{children}</dd>
    </div>
  );
}

function SubscriptionHeader({
  subscriber: sub,
  offline,
  plans,
  simulatedTo,
  today,
}: {
  subscriber: Subscriber;
  offline: boolean;
  plans: Pick<BillingPlan, "id" | "name" | "price">[];
  simulatedTo: string | undefined;
  today: string;
}) {
  const inTrial = !!sub.trialEndsAt && sub.status === "ACTIVE";
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="font-mono text-lg font-semibold text-zinc-50 break-all">
            {sub.id}
          </h1>
          <Badge status={sub.status} />
          <CopyButton text={sub.id} label="Copy subscription ID" />
          <OpenInExplorer
            operation={RESOURCE_READS.subscription.operation}
            id={sub.id}
          />
        </div>
        {/* Why, not just what: PayPal requires a reason on suspend and
            cancel, and the status alone never says which applies. */}
        {sub.statusReason && (
          <p className="text-sm text-zinc-400">
            Reason: <span className="text-zinc-200">{sub.statusReason}</span>
          </p>
        )}
      </div>

      <dl className="grid grid-cols-1 gap-4 rounded-lg border border-zinc-800 bg-zinc-900 p-5 sm:grid-cols-2 lg:grid-cols-3">
        <Fact term="Plan">
          {sub.planName}
          <span className="mt-0.5 block font-mono text-xs break-all text-zinc-400">
            {sub.planId}
          </span>
        </Fact>
        <Fact term="Customer">
          <Link
            href={`/dashboard/customers/${encodeURIComponent(sub.email)}`}
            className="break-all text-zinc-200 transition-colors hover:text-blue-400"
          >
            {sub.email}
          </Link>
        </Fact>
        <Fact term="Price">
          {sub.price
            ? `${fmtCurrency(sub.price.amount, sub.price.currency)} per cycle`
            : "Unknown"}
        </Fact>
        <Fact term="Next billing">
          {nextBillingLabel(sub.nextBillingDate, sub.status)}
          <SimulatedToChip day={simulatedTo} today={today} />
        </Fact>
        {inTrial && sub.trialEndsAt && (
          <Fact term="Trial ends">{fmtDate(sub.trialEndsAt)}</Fact>
        )}
        {!!sub.outstandingBalance && (
          <Fact term="Outstanding balance">
            {/* The balance borrows the subscription's currency, so with no
                stated price there is no currency to print it in. */}
            <span className="text-amber-400">
              {sub.price
                ? fmtCurrency(sub.outstandingBalance, sub.price.currency)
                : "Amount owed, currency unknown"}
            </span>
            <span className="mt-0.5 block text-xs text-zinc-400">
              POST /v1/billing/subscriptions/{"{id}"}/capture collects it.
            </span>
          </Fact>
        )}
        <Fact term="Created">{fmtDateTimeMedium(sub.createdAt)}</Fact>
      </dl>

      <div className="flex flex-col gap-2">
        <SubscriberActions
          subscriptionId={sub.id}
          status={sub.status}
          planId={sub.planId}
          inTrial={inTrial}
          plans={plans}
          offline={offline}
          nextChargeDate={nextChargeDay(sub)}
        />
        <p className="text-xs text-zinc-400">
          {offline
            ? "Simulate runs offline billing events. Suspend, reactivate and cancel fire the same webhooks real PayPal sends."
            : "Suspend, reactivate and cancel call the real Subscriptions API."}
        </p>
      </div>
    </div>
  );
}

// ─── Overview ─────────────────────────────────────────────────────────────────

async function Overview({
  subscriber,
  offline,
}: {
  subscriber: Subscriber;
  offline: boolean;
}) {
  const [timeline, transactions, calls, callCount] = await Promise.all([
    getSubscriptionTimeline(subscriber),
    getSubscriptionTransactions(subscriber.id),
    getApiLogSummariesForResource(
      subscriber.id,
      "subscription",
      CORRELATED_CALLS_SHOWN,
    ),
    countApiLogsForResource(subscriber.id, "subscription"),
  ]);

  return (
    <>
      <section aria-labelledby="subscription-timeline-title">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <SectionLabel id="subscription-timeline-title">
            Lifecycle timeline
          </SectionLabel>
          {/* Named as a partial view only when it IS one: past the delivery
              bound the oldest deliveries are cut, and an unexplained gap
              reads as events PayPal never sent (#841). */}
          {timeline.deliveries.total > timeline.deliveries.read && (
            <span className="text-xs text-zinc-400">
              Showing the {timeline.deliveries.read} most recent of{" "}
              {timeline.deliveries.total} webhook deliveries
            </span>
          )}
        </div>
        <div className="flex flex-col gap-4">
          <EventTimeline
            events={timeline.events}
            idPrefix="subscription-timeline"
          />
          {timeline.deliveries.read === 0 && (
            <EmptyPanel
              message="No webhook deliveries name this subscription yet."
              hint={
                offline
                  ? "Approve it, or use Simulate above, and the events it sends land here."
                  : "Deliveries PayPal sends through the tunnel or the poll relay land here."
              }
            />
          )}
        </div>
      </section>

      {/* Unnamed: the table's scroller below is the region the heading
          names, as components/docs/compatibility-matrix.tsx does, so a
          landmark list reads one region for one table. */}
      <section>
        <SectionLabel id="subscription-transactions-title" className="mb-4">
          Transactions
        </SectionLabel>
        <Transactions
          rows={transactions.rows}
          source={transactions.source}
          offline={offline}
        />
      </section>

      <RecordedCalls
        calls={calls}
        total={callCount}
        allHref={apiLogFilterHref({
          resource: subscriber.id,
          kind: "subscription",
        })}
        scope={<span className="font-mono">{subscriber.id}</span>}
        journeyId={subscriber.id}
        headingId="subscription-calls-title"
      />
    </>
  );
}

/** A money figure, or the word when the answer stated none. */
function money(value: Money | null): string {
  return value ? fmtCurrency(value.amount, value.currency) : "Unknown";
}

function Transactions({
  rows,
  source,
  offline,
}: {
  rows: SubscriptionTransactionRow[];
  source: AnswerSource;
  offline: boolean;
}) {
  if (source.kind === "none") {
    return (
      <EmptyPanel
        message={
          offline
            ? "The emulator does not hold this subscription's payment history yet."
            : "No transactions list is recorded for this subscription."
        }
        hint={
          offline
            ? "Load sample data in Settings to store the samples, then reload."
            : `Call ${SUBSCRIPTION_TRANSACTIONS_OPERATION} through the recording proxy and its answer is listed here. PayPal Emulator does not call PayPal to draw this page.`
        }
      />
    );
  }

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900">
      <p className="border-b border-zinc-800 px-5 py-3 text-xs text-zinc-400">
        <AnswerSourceLine
          source={source}
          operation={SUBSCRIPTION_TRANSACTIONS_OPERATION}
        />
      </p>
      {rows.length === 0 ? (
        <p className="px-5 py-6 text-sm text-zinc-400">
          No payments yet.{" "}
          {offline
            ? "Renew now in the Simulate menu bills a cycle and lists it here."
            : "A sale PayPal bills for this subscription is listed in the next recorded answer."}
        </p>
      ) : (
        // On a phone the six columns scroll sideways: tabIndex and the
        // region role make that scroll reachable without a pointer (axe:
        // scrollable-region-focusable, serious), named by the heading.
        <div
          role="region"
          aria-labelledby="subscription-transactions-title"
          tabIndex={0}
          className="overflow-x-auto focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500"
        >
          <table className="w-full min-w-[40rem] text-sm">
            <thead>
              <tr className="border-b border-zinc-800">
                <th className="px-5 py-3 text-left font-medium text-zinc-400">
                  Sale ID
                </th>
                <th className="px-5 py-3 text-left font-medium text-zinc-400">
                  Billed
                </th>
                <th className="px-5 py-3 text-left font-medium text-zinc-400">
                  Status
                </th>
                <th className="px-5 py-3 text-right font-medium text-zinc-400">
                  Gross
                </th>
                <th className="px-5 py-3 text-right font-medium text-zinc-400">
                  Fee
                </th>
                <th className="px-5 py-3 text-right font-medium text-zinc-400">
                  Net
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {rows.map((row) => (
                <tr key={row.id}>
                  <td className="px-5 py-3 font-mono text-xs text-zinc-300">
                    {row.id}
                  </td>
                  <td className="px-5 py-3 text-xs text-zinc-400">
                    {row.time ? fmtDateTimeMedium(row.time) : "Unknown"}
                  </td>
                  <td className="px-5 py-3 font-mono text-xs text-zinc-300">
                    {row.status}
                  </td>
                  <MoneyCell>{money(row.gross)}</MoneyCell>
                  <MoneyCell>{money(row.fee)}</MoneyCell>
                  <MoneyCell>{money(row.net)}</MoneyCell>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
