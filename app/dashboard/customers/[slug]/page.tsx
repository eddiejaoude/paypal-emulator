import type { Metadata } from "next";
import { redirect } from "next/navigation";
import Link from "next/link";
import {
  getCustomer,
  getCustomerTimeline,
  getDeliveriesNaming,
  type CustomerTimelineEvent,
} from "@/lib/paypal";
import { getApiLogSummariesForResources } from "@/lib/api-log-store";
import { isOffline } from "@/lib/env";
import {
  fmtCurrency,
  fmtCurrencyList,
  fmtDate,
  fmtDateTimeMedium,
} from "@/lib/format";
import { selectedTab, tabLinks } from "@/lib/object-tabs";
import { Badge } from "@/components/ui/badge";
import {
  DeliveryList,
  EVENTS_SHOWN,
  SANDBOX_DELIVERIES_HINT,
} from "@/components/dashboard/delivery-list";
import { PaymentProvenanceChip } from "@/components/dashboard/payment-provenance";
import {
  LOGS_SHOWN,
  RecordedCalls,
} from "@/components/dashboard/recorded-calls";
import { TimelineKindPill } from "@/components/dashboard/timeline-kind-pill";
import { SubscriberPriceCell } from "@/components/dashboard/subscriber-price";
import { StatCard } from "@/components/ui/stat-card";
import { EmptyRow, EmptyPanel } from "@/components/ui/empty-state";
import { UrlTabs } from "@/components/ui/url-tabs";
import { isOrder, paypalIdFor, type Customer } from "@/types";
import { getVaultTokensForEmail } from "@/lib/vault-store";
import { DeleteSavedMethod } from "@/components/dashboard/saved-methods";
import { SectionLabel } from "@/components/ui/section-label";
import { MoneyCell } from "@/components/ui/money-cell";
import { nextBillingLabel } from "@/lib/subscription-status";
import { subscriberHref } from "@/lib/subscriber-href";

interface PageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ tab?: string | string[] }>;
}

/**
 * Tab order, left to right (lib/object-tabs.ts). No Resource JSON tab: PayPal
 * has no customer resource for it to show (see the note under the header).
 */
const CUSTOMER_TABS = ["overview", "logs", "events"] as const;

/** The saved methods heading, where focus goes after Forget removes a row. */
const SAVED_METHODS_HEADING_ID = "saved-methods-heading";

// ─── Timeline colours ──────────────────────────────────────────────────────────

const DOT: Record<CustomerTimelineEvent["color"], string> = {
  green: "bg-green-400",
  red: "bg-red-400",
  amber: "bg-amber-400",
  blue: "bg-blue-400",
  orange: "bg-orange-400",
  zinc: "bg-zinc-500",
};

const LABEL: Record<CustomerTimelineEvent["color"], string> = {
  green: "text-green-400",
  red: "text-red-400",
  amber: "text-amber-400",
  blue: "text-blue-400",
  orange: "text-orange-400",
  zinc: "text-zinc-400",
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getInitials(email: string): string {
  const name = email.split("@")[0] ?? email;
  const parts = name.split(/[._-]/).filter(Boolean);
  // Two parts is what "at least two" meant, and filter(Boolean) leaves
  // only non-empty ones — so both heads are there to read.
  const [first, second] = parts;
  if (first && second) {
    return (first.charAt(0) + second.charAt(0)).toUpperCase();
  }
  return name.slice(0, 2).toUpperCase();
}

/**
 * Latest activity across both lists.
 *
 * Safe against the read cap: both lists are newest-first, so the newest row
 * is the one the cap keeps. "First seen" is the opposite case and comes from
 * the store's aggregate instead (lib/sync-store.ts, getCustomerRecords).
 */
function getLastActive(
  customer: Awaited<ReturnType<typeof getCustomer>>,
): string | null {
  if (!customer) return null;
  const dates = [
    ...customer.payments.map((p) => p.createdAt),
    ...customer.subscriptions.map((s) => s.createdAt),
  ];
  return dates.sort().at(-1) ?? null;
}

// ─── Page ─────────────────────────────────────────────────────────────────────

/**
 * The slug IS the customer's email — the page decodes the same value for its
 * <h1> — so the tab can name the customer without a second read (#7).
 */
export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { slug } = await params;
  return { title: `Customer ${decodeURIComponent(slug)}` };
}

/**
 * One customer: everything PayPal Emulator holds under one payer email
 * (#1223 adds the Logs and Events tabs across those records).
 */
export default async function CustomerDetailPage({
  params,
  searchParams,
}: PageProps) {
  const [{ slug }, { tab: rawTab }] = await Promise.all([params, searchParams]);
  const email = decodeURIComponent(slug);
  const customer = await getCustomer(email);

  // A sync or sample/real mode switch can remove this customer's records —
  // redirect to the list with a note rather than stranding the user on a 404.
  if (!customer) {
    redirect(`/dashboard/customers?missing=${encodeURIComponent(email)}`);
  }

  const { totals } = customer;
  const activePlanNames = customer.subscriptions
    .filter((s) => s.status === "ACTIVE")
    .map((s) => s.planName);
  const lastActive = getLastActive(customer);
  const initials = getInitials(email);
  const tab = selectedTab(rawTab, CUSTOMER_TABS);
  const href = `/dashboard/customers/${encodeURIComponent(email)}`;
  // Only the Overview reads these, so only the Overview pays for them.
  const overview =
    tab === "overview" ? await overviewRecords(customer, email) : null;

  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      {/* Breadcrumb */}
      <div className="flex items-center gap-2 text-xs text-zinc-400">
        <Link
          href="/dashboard/customers"
          className="hover:text-zinc-400 transition-colors"
        >
          Customers
        </Link>
        <span>/</span>
        <span className="text-zinc-400 break-all">{email}</span>
      </div>

      {/* Header */}
      <div className="flex items-start gap-5">
        <div className="flex h-14 w-14 flex-shrink-0 items-center justify-center rounded-full bg-zinc-700 text-base font-semibold text-zinc-100 select-none">
          {initials}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold text-zinc-50 break-all">
              {email}
            </h1>
            {totals.activeSubscriptions > 0 && <Badge status="ACTIVE" />}
          </div>

          <p className="mt-1 text-sm text-zinc-400">
            Customer since {fmtDate(customer.firstSeen)}
            {lastActive && lastActive !== customer.firstSeen && (
              <> · Last active {fmtDate(lastActive)}</>
            )}
          </p>

          <div className="mt-3 flex flex-wrap items-center gap-4 text-xs">
            <a
              href={`mailto:${email}`}
              className="flex items-center gap-1.5 text-zinc-400 hover:text-zinc-300 transition-colors"
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden
              >
                <rect
                  x="1"
                  y="3"
                  width="14"
                  height="10"
                  rx="1.5"
                  stroke="currentColor"
                  strokeWidth="1.3"
                />
                <path
                  d="M1 5l7 5 7-5"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinejoin="round"
                />
              </svg>
              {email}
            </a>

            {activePlanNames.length > 0 && (
              <span className="flex items-center gap-1.5 text-zinc-400">
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden
                >
                  <path
                    d="M8 1L10.09 5.26L14.83 5.99L11.41 9.32L12.18 14.07L8 11.87L3.82 14.07L4.59 9.32L1.17 5.99L5.91 5.26L8 1Z"
                    stroke="currentColor"
                    strokeWidth="1.3"
                    strokeLinejoin="round"
                  />
                </svg>
                {activePlanNames.join(", ")}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* The one line #1223 asks for in place of a Resource JSON tab, so
          its absence reads as a fact about PayPal and not as a gap here. */}
      <p className="text-xs text-zinc-400">
        PayPal has no customer resource: a customer here is a payer email PayPal
        Emulator groups orders and subscriptions by, so there is no Resource
        JSON to show.
      </p>

      <UrlTabs
        label="Customer views"
        idPrefix="customer"
        tabs={tabLinks(href, CUSTOMER_TABS)}
        selected={tab}
        panelClassName="flex flex-col gap-8"
      >
        {overview ? (
          <CustomerOverview
            customer={customer}
            activePlanNames={activePlanNames}
            lastActive={lastActive}
            {...overview}
          />
        ) : tab === "logs" ? (
          <CustomerLogs customer={customer} />
        ) : (
          <CustomerEvents customer={customer} />
        )}
      </UrlTabs>
    </div>
  );
}

// ─── Tabs ─────────────────────────────────────────────────────────────────────

/**
 * The ids a delivery or a recorded call can name this customer's records
 * by: the payments and subscriptions the Overview lists. Those are the
 * capped recent lists (CUSTOMER_HISTORY_LIMIT each, newest first, see
 * `Customer` in types/index.ts), unlike the page's whole-history `totals`,
 * so the Logs and Events counts are across these records only, the same
 * set the Overview's timeline draws, and both tabs say so beside the count
 * (recordsNote).
 */
function customerRefs(customer: Customer) {
  return [
    ...customer.payments.map((payment) => ({
      id: paypalIdFor(payment),
      kind: isOrder(payment) ? ("order" as const) : ("transaction" as const),
    })),
    ...customer.subscriptions.map((sub) => ({
      id: sub.id,
      kind: "subscription" as const,
    })),
  ];
}

/** What a Logs or Events count is across, so it is not read as whole-history. */
function recordsNote(customer: Customer): string {
  const records = customer.payments.length + customer.subscriptions.length;
  return `across the ${records} ${records === 1 ? "payment or subscription" : "payments and subscriptions"} listed on the Overview`;
}

/**
 * The Logs tab: every recorded call that named one of the customer's
 * listed payments or subscriptions, each once. No one API Requests filter
 * names them all, so each call links to its own row, and each record's
 * page has the calls for that record alone.
 */
async function CustomerLogs({ customer }: { customer: Customer }) {
  const { calls, total } = await getApiLogSummariesForResources(
    customerRefs(customer),
    LOGS_SHOWN,
  );
  return (
    <RecordedCalls
      calls={calls}
      total={total}
      scope="one of this customer's payments or subscriptions"
      headingId="customer-logs-title"
      countNote={recordsNote(customer)}
    />
  );
}

/**
 * The Events tab: the deliveries that named one of the customer's payments
 * or subscriptions, the ones the Overview's timeline draws.
 */
async function CustomerEvents({ customer }: { customer: Customer }) {
  const [offline, { deliveries, total }] = await Promise.all([
    isOffline(),
    getDeliveriesNaming(
      customerRefs(customer).map((ref) => ref.id),
      EVENTS_SHOWN,
    ),
  ]);
  return (
    <DeliveryList
      deliveries={deliveries}
      total={total}
      emptyHint={
        offline
          ? "Events about this customer's orders and subscriptions land here as the emulator sends them."
          : SANDBOX_DELIVERIES_HINT
      }
      headingId="customer-events-title"
      countNote={recordsNote(customer)}
    />
  );
}

/**
 * What only the Overview reads: the timeline and the saved methods. Read
 * when the Overview is the tab on screen, and before rendering, so the
 * Overview stays a plain component of the page's tree.
 */
async function overviewRecords(customer: Customer, email: string) {
  const [{ events: timeline, deliveries }, savedMethods] = await Promise.all([
    getCustomerTimeline(customer),
    // Saved payment methods are keyed by the buyer's email, like every other
    // record this page groups (lib/vault-store.ts).
    getVaultTokensForEmail(email),
  ]);
  return { timeline, deliveries, savedMethods };
}

/** The Overview tab: the customer page as it was before the tabs. */
function CustomerOverview({
  customer,
  activePlanNames,
  lastActive,
  timeline,
  deliveries,
  savedMethods,
}: {
  customer: Customer;
  activePlanNames: string[];
  lastActive: string | null;
} & Awaited<ReturnType<typeof overviewRecords>>) {
  const { totals } = customer;
  // Averages only make sense within one currency — use the largest one and
  // divide by the completed payments in that same currency. Both figures are
  // whole-history, so the average does not change with the read cap.
  const primarySpend = customer.spend[0];
  const completedInPrimary = primarySpend?.completed ?? 0;
  const avgPayment =
    primarySpend && completedInPrimary > 0
      ? primarySpend.total / completedInPrimary
      : 0;

  return (
    <>
      {/* Stats */}
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <StatCard
          label="Total spend"
          value={fmtCurrencyList(customer.spend)}
          sub={`${totals.completedPayments} completed payment${totals.completedPayments !== 1 ? "s" : ""}`}
        />
        <StatCard
          label="Avg. payment"
          value={
            avgPayment > 0 && primarySpend
              ? fmtCurrency(avgPayment, primarySpend.currency)
              : "None"
          }
          sub={
            customer.spend.length > 1
              ? `across ${completedInPrimary} completed (${primarySpend?.currency})`
              : `across ${completedInPrimary} completed`
          }
        />
        <StatCard
          label="Subscriptions"
          value={totals.subscriptions.toString()}
          sub={
            totals.activeSubscriptions > 0
              ? `${totals.activeSubscriptions} active · ${activePlanNames[0] ?? ""}`
              : "none active"
          }
        />
        <StatCard
          label="Last active"
          value={lastActive ? fmtDate(lastActive) : "Never"}
          sub={`first seen ${fmtDate(customer.firstSeen)}`}
        />
      </div>

      {/* Timeline */}
      <section>
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <SectionLabel>Timeline</SectionLabel>
          <span className="font-mono text-[10px] text-zinc-400">
            {timeline.length} events
          </span>
          {/* Named as a partial view only when it IS one, like the payments
              and subscriptions lists below: past the delivery bound the
              oldest webhook rows are cut, and an unexplained gap reads as
              deliveries PayPal never sent (#841). */}
          {deliveries.total > deliveries.read && (
            <span className="text-xs text-zinc-400">
              Showing the {deliveries.read} most recent of {deliveries.total}{" "}
              webhook deliveries
            </span>
          )}
        </div>

        {timeline.length === 0 ? (
          <EmptyPanel
            message="No timeline events yet."
            hint="Events appear here once orders, subscriptions, or webhooks are linked to this customer."
          />
        ) : (
          <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-6">
            <div className="space-y-0">
              {timeline.map((ev, i) => (
                <div key={ev.id} className="flex items-start gap-4">
                  {/* Dot + connector */}
                  <div className="flex flex-col items-center">
                    <div
                      className={`mt-1.5 h-2 w-2 flex-shrink-0 rounded-full ${DOT[ev.color]}`}
                    />
                    {i < timeline.length - 1 && (
                      <div
                        className="w-px flex-1 bg-zinc-800 mt-1.5"
                        style={{ minHeight: "40px" }}
                      />
                    )}
                  </div>

                  {/* Content */}
                  <div className="flex-1 min-w-0 pb-5">
                    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        {/* Kind pill */}
                        <TimelineKindPill kind={ev.kind} />

                        {/* Label — link if href present */}
                        {ev.href ? (
                          <Link
                            href={ev.href}
                            className={`text-sm font-medium transition-colors hover:underline ${LABEL[ev.color]} ${ev.kind === "webhook" ? "font-mono text-xs" : ""}`}
                          >
                            {ev.label}
                          </Link>
                        ) : (
                          <span
                            className={`text-sm font-medium ${LABEL[ev.color]} ${ev.kind === "webhook" ? "font-mono text-xs" : ""}`}
                          >
                            {ev.label}
                          </span>
                        )}
                      </div>

                      {/* Timestamp */}
                      <span
                        className="flex-shrink-0 font-mono text-[11px] text-zinc-400"
                        title={ev.timestamp}
                      >
                        {fmtDateTimeMedium(ev.timestamp)}
                      </span>
                    </div>

                    {/* Detail */}
                    {ev.detail && (
                      <p
                        className="mt-0.5 font-mono text-xs text-zinc-400 truncate"
                        title={ev.detail}
                      >
                        {ev.detail}
                      </p>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Payments */}
      <section>
        <SectionLabel className="mb-3">Payments</SectionLabel>
        <div className="rounded-lg border border-zinc-800 bg-zinc-900">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[36rem] text-sm">
              <thead>
                <tr className="border-b border-zinc-800">
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Payment ID
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Status
                  </th>
                  <th className="px-5 py-3.5 text-right font-medium text-zinc-400">
                    Amount
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Type
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Date
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800">
                {customer.payments.length === 0 && (
                  <EmptyRow
                    colSpan={5}
                    message="No payments for this customer yet."
                  />
                )}
                {customer.payments.map((payment) => (
                  <tr
                    key={payment.id}
                    className="transition-colors hover:bg-zinc-800/40"
                  >
                    <td className="px-5 py-4">
                      {/* PayPal's id is the label; PayPal Emulator's row key is what
                          the link addresses. */}
                      <Link
                        href={`/dashboard/payments/${encodeURIComponent(payment.id)}`}
                        className="font-mono text-xs font-medium text-zinc-300 hover:text-blue-400 transition-colors"
                        title={`${paypalIdFor(payment)} · PayPal Emulator row ${payment.id}`}
                      >
                        {paypalIdFor(payment).length > 20
                          ? `${paypalIdFor(payment).slice(0, 8)}…${paypalIdFor(payment).slice(-6)}`
                          : paypalIdFor(payment)}
                      </Link>
                    </td>
                    <td className="px-5 py-4">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <Badge status={payment.status} />
                        {/* A payer reaches this page through the same rows
                            the Payments table lists, observations included,
                            so the mark has to travel with them: their money
                            is left out of this customer's spend for the same
                            reason it is left out of the Overview. */}
                        <PaymentProvenanceChip source={payment.source} />
                      </span>
                    </td>
                    <MoneyCell>
                      {fmtCurrency(payment.amount, payment.currency)}
                    </MoneyCell>
                    <td className="px-5 py-4">
                      <span
                        className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 font-mono text-xs text-zinc-400"
                        title={
                          isOrder(payment)
                            ? "An Orders v2 order: intent is a real field of the order"
                            : "A Transaction Search reporting row: PayPal reports no intent"
                        }
                      >
                        {isOrder(payment)
                          ? `Order · ${payment.intent}`
                          : "Transaction"}
                      </span>
                    </td>
                    <td
                      className="px-5 py-4 text-xs text-zinc-400"
                      title={fmtDateTimeMedium(payment.createdAt)}
                    >
                      {fmtDate(payment.createdAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex items-center justify-between border-t border-zinc-800 px-5 py-3">
            {/* Named as a partial view only when it IS one, like the sync
                history page — most customers fit inside the cap. */}
            <p className="text-xs text-zinc-400">
              {totals.payments > customer.payments.length
                ? `Showing the ${customer.payments.length} most recent of ${totals.payments} payments`
                : `${totals.payments} payments`}
            </p>
            {customer.spend.length > 0 && (
              <p className="text-xs text-zinc-400">
                Total:{" "}
                <span className="text-zinc-400">
                  {fmtCurrencyList(customer.spend)}
                </span>
              </p>
            )}
          </div>
        </div>
      </section>

      {/* Saved payment methods (Payment Method Tokens v3) */}
      <section>
        {/* Focusable by script only: where focus lands when Forget removes
            the row it was in, rather than dropping to <body> (#1193). */}
        <SectionLabel
          id={SAVED_METHODS_HEADING_ID}
          tabIndex={-1}
          className="mb-3 rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
        >
          Saved payment methods
        </SectionLabel>
        <div className="rounded-lg border border-zinc-800 bg-zinc-900">
          {/* On a phone the five columns scroll sideways, and with no saved
              method the table holds nothing focusable: tabIndex and the
              region role make that scroll reachable without a pointer (axe:
              scrollable-region-focusable, serious), named by the heading. */}
          <div
            role="region"
            aria-labelledby={SAVED_METHODS_HEADING_ID}
            tabIndex={0}
            className="overflow-x-auto focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500"
          >
            <table className="w-full min-w-[36rem] text-sm">
              <thead>
                <tr className="border-b border-zinc-800">
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Token ID
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Method
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Saved
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Source
                  </th>
                  <th className="px-5 py-3.5 text-right font-medium text-zinc-400">
                    Action
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800">
                {savedMethods.length === 0 && (
                  <EmptyRow
                    colSpan={5}
                    message="No saved payment methods for this customer yet."
                  />
                )}
                {savedMethods.map((method) => (
                  <tr
                    key={method.id}
                    className="transition-colors hover:bg-zinc-800/40"
                  >
                    <td className="px-5 py-4 font-mono text-xs text-zinc-300">
                      {method.id}
                    </td>
                    <td className="px-5 py-4 text-xs text-zinc-300">
                      {method.sourceType === "CARD"
                        ? `${method.cardBrand ?? "Card"} ···· ${method.cardLastDigits ?? "????"}`
                        : `PayPal wallet${method.usageType ? ` · ${method.usageType}` : ""}`}
                      {method.cardExpiry && (
                        <span className="ml-2 font-mono text-[10px] text-zinc-400">
                          exp {method.cardExpiry}
                        </span>
                      )}
                    </td>
                    <td
                      className="px-5 py-4 text-xs text-zinc-400"
                      title={fmtDateTimeMedium(method.createdAt)}
                    >
                      {fmtDate(method.createdAt)}
                    </td>
                    <td className="px-5 py-4 text-xs text-zinc-400">
                      {method.orderId ? (
                        <Link
                          href={`/dashboard/payments/${encodeURIComponent(method.orderId)}`}
                          className="font-mono text-xs hover:text-blue-400 transition-colors"
                          title="Vaulted by this order's capture (store_in_vault: ON_SUCCESS)"
                        >
                          {method.orderId}
                        </Link>
                      ) : (
                        <span title="Saved with the Payment Method Tokens API, without a purchase">
                          Vault API
                        </span>
                      )}
                    </td>
                    <td className="px-5 py-4 text-right">
                      <DeleteSavedMethod
                        tokenId={method.id}
                        headingId={SAVED_METHODS_HEADING_ID}
                        label={
                          method.sourceType === "CARD"
                            ? `${method.cardBrand ?? "card"} ···· ${method.cardLastDigits ?? ""}`.trim()
                            : "PayPal wallet"
                        }
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="border-t border-zinc-800 px-5 py-3">
            <p className="text-xs text-zinc-400">
              {savedMethods.length} saved method
              {savedMethods.length !== 1 ? "s" : ""} · charge one with{" "}
              <code className="font-mono text-[10px] text-zinc-400">
                payment_source.card.vault_id
              </code>{" "}
              · see <Link href="/docs/vault">the vault docs</Link>
            </p>
          </div>
        </div>
      </section>

      {/* Subscriptions */}
      <section>
        <SectionLabel className="mb-3">Subscriptions</SectionLabel>
        <div className="rounded-lg border border-zinc-800 bg-zinc-900">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[36rem] text-sm">
              <thead>
                <tr className="border-b border-zinc-800">
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Subscription ID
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
                    Started
                  </th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Next billing
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800">
                {customer.subscriptions.length === 0 && (
                  <EmptyRow
                    colSpan={6}
                    message="No subscriptions for this customer yet."
                  />
                )}
                {customer.subscriptions.map((sub) => (
                  <tr
                    key={sub.id}
                    className="transition-colors hover:bg-zinc-800/40"
                  >
                    <td className="px-5 py-4">
                      <Link
                        href={subscriberHref(sub.id)}
                        className="font-mono text-xs font-medium text-zinc-300 hover:text-blue-400 transition-colors"
                        title={sub.id}
                      >
                        {sub.id.length > 20
                          ? `${sub.id.slice(0, 8)}…${sub.id.slice(-6)}`
                          : sub.id}
                      </Link>
                    </td>
                    <td className="px-5 py-4">
                      <div>
                        <p className="text-xs font-medium text-zinc-300">
                          {sub.planName}
                        </p>
                        <p className="mt-0.5 font-mono text-[10px] text-zinc-400">
                          {sub.planId}
                        </p>
                      </div>
                    </td>
                    <SubscriberPriceCell price={sub.price} />
                    <td className="px-5 py-4">
                      <Badge status={sub.status} />
                    </td>
                    <td className="px-5 py-4 text-xs text-zinc-400">
                      {fmtDate(sub.createdAt)}
                    </td>
                    <td className="px-5 py-4 text-xs text-zinc-400">
                      {nextBillingLabel(sub.nextBillingDate, sub.status)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="border-t border-zinc-800 px-5 py-3">
            <p className="text-xs text-zinc-400">
              {totals.subscriptions > customer.subscriptions.length
                ? `Showing the ${customer.subscriptions.length} most recent of ${totals.subscriptions} subscriptions`
                : `${totals.subscriptions} subscription${totals.subscriptions !== 1 ? "s" : ""}`}
              {totals.activeSubscriptions > 0 &&
                ` · ${totals.activeSubscriptions} active`}
            </p>
          </div>
        </div>
      </section>
    </>
  );
}
