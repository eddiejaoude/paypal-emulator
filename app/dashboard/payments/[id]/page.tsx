import type { Metadata } from "next";
import { redirect } from "next/navigation";
import Link from "next/link";
import {
  countPaymentsForTransactionId,
  getDeliveriesNaming,
  getPaymentWithTimeline,
} from "@/lib/paypal";
import { fmtCurrency, fmtDateTimeMedium } from "@/lib/format";
import type { ResourceKind } from "@/lib/request-correlation";
import { RESOURCE_READS, transactionRead } from "@/lib/resource-json";
import { RESOURCE_TABS, selectedTab, tabLinks } from "@/lib/object-tabs";
import { EventTimeline } from "@/components/dashboard/event-timeline";
import {
  DeliveryList,
  EVENTS_SHOWN,
  SANDBOX_DELIVERIES_HINT,
} from "@/components/dashboard/delivery-list";
import { OpenInExplorer } from "@/components/dashboard/open-in-explorer";
import { ResourceLogs } from "@/components/dashboard/recorded-calls";
import { ResourceJsonTab } from "@/components/dashboard/resource-json-tab";
import { Badge } from "@/components/ui/badge";
import { StatCard } from "@/components/ui/stat-card";
import { EmptyPanel } from "@/components/ui/empty-state";
import { UrlTabs } from "@/components/ui/url-tabs";
import {
  customerLabelFor,
  isOrder,
  isPaymentTransaction,
  OBSERVED_PAYMENT_SOURCES,
  paypalIdFor,
} from "@/types";
import { CopyButton } from "@/components/ui/copy-button";
import { PaymentActions } from "@/components/dashboard/payment-actions";
import { isOffline } from "@/lib/env";
import { hasSyncedTransactions } from "@/lib/sync-store";
import { SectionLabel } from "@/components/ui/section-label";
import { PaymentProvenanceChip } from "@/components/dashboard/payment-provenance";

interface PageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string | string[] }>;
}

// ─── Reference types ──────────────────────────────────────────────────────────

/** paypal_reference_id_type, spelled out. Unknown codes stay neutral. */
const REFERENCE_LABELS: Record<string, string> = {
  ODR: "order",
  TXN: "transaction",
  SUB: "subscription",
  PAP: "pre-approved payment",
};

// ─── Page ─────────────────────────────────────────────────────────────────────

/**
 * The tab names the payment rather than the section (#7): with three detail
 * pages open, "Payments · PayPal Emulator" three times tells the developer
 * nothing. The route id IS the identifier the page keys off, so this needs no
 * read of its own.
 */
export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { id } = await params;
  return { title: `Payment ${id}` };
}

/**
 * One payment (#1223): Overview is the page as it always was (the header,
 * the figures and the timeline); Resource JSON is the order or capture as
 * the developer's app receives it; Logs is the recorded calls that named
 * it, which used to sit under the timeline; Events is the webhook
 * deliveries that named it.
 */
export default async function PaymentDetailPage({
  params,
  searchParams,
}: PageProps) {
  const [{ id }, { tab: rawTab }] = await Promise.all([params, searchParams]);
  const payment = await getPaymentWithTimeline(id);

  // Nothing resolved. Two different reasons, two different destinations:
  //
  //   - The id is a PayPal transaction_id covering SEVERAL reporting rows, so
  //     it identifies no single row. Show the list filtered by it and let the
  //     developer pick the row they meant, rather than choosing one for them.
  //   - Otherwise the record really is gone: a sync or a sample/real mode
  //     switch can remove it (samples purged on real sync, real rows wiped by
  //     "Load sample data"). This page re-renders in place whenever an action
  //     revalidates the dashboard, so a 404 would strand the user — send them
  //     to the list with a note.
  if (!payment) {
    const sharing = await countPaymentsForTransactionId(id);
    redirect(
      sharing > 1
        ? `/dashboard/payments?q=${encodeURIComponent(id)}`
        : `/dashboard/payments?missing=${encodeURIComponent(id)}`,
    );
  }

  // The heading names PayPal's id — an order id, or a reporting row's
  // transaction_id. PayPal Emulator's row key is what the URL carries and is shown
  // separately below, so the two are never confused for each other.
  const paypalId = paypalIdFor(payment);
  const shortId =
    paypalId.length > 18
      ? `${paypalId.slice(0, 10)}…${paypalId.slice(-6)}`
      : paypalId;

  // The kind of resource this page is about, for the Logs tab's
  // correlation. Correlated by the PayPal id AND the kind: the id is the
  // value the proxy saw in a path or a response body, so the link is
  // evidence rather than a match on amount or time (issue #283 item 14), and
  // the kind is what keeps an Orders v2 record and a Transaction Search row
  // apart when their ids collide. Matching on the id alone listed one
  // capture call on both timelines, which is the merge this item exists to
  // refuse (found in review).
  const paypalKind: ResourceKind = isPaymentTransaction(payment)
    ? "transaction"
    : "order";
  // The read whose answer is this record as the app receives it: the order,
  // or for a reporting row the capture, authorization or refund its event
  // code says its transaction id names.
  const read = isOrder(payment)
    ? RESOURCE_READS.order
    : transactionRead(payment.eventCode);
  const tab = selectedTab(rawTab, RESOURCE_TABS);
  const href = `/dashboard/payments/${encodeURIComponent(payment.id)}`;
  const [offline, synced] = await Promise.all([
    isOffline(),
    hasSyncedTransactions(),
  ]);
  // Same rule as the table: money actions belong to real records only, so the
  // static pre-sync sample rows (credentials set, never synced) get none.
  // Without this the detail page offered LESS than the row that linked to it.
  //
  // An observation is exempt, and has to be: the recording proxy wrote it
  // from PayPal's own answer, so it is real before any sync has succeeded,
  // and Remove is the one action it has (#339).
  const showActions =
    offline || synced || OBSERVED_PAYMENT_SOURCES.includes(payment.source);

  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      {/* Breadcrumb */}
      <div className="flex items-center gap-2 text-xs text-zinc-400">
        <Link
          href="/dashboard/payments"
          className="hover:text-zinc-400 transition-colors"
        >
          Payments
        </Link>
        <span>/</span>
        <span className="font-mono text-zinc-400">{shortId}</span>
      </div>

      {/* Header */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="font-mono text-lg font-semibold text-zinc-50 break-all">
            {paypalId}
          </h1>
          <Badge status={payment.status} />
          {/* Same chip and same words as the row that linked here: this page
              must not be the surface where an observed payment looks
              settled. */}
          <PaymentProvenanceChip source={payment.source} />
          {/* Two copy controls on one page: each says WHICH id it takes, or
              the second "Copy ID" is a coin toss between a PayPal id and a
              PayPal Emulator row key that must never be sent to a PayPal API. */}
          <CopyButton text={paypalId} label="Copy PayPal ID" />
          <OpenInExplorer operation={read.operation} id={paypalId} />
        </div>
        {isPaymentTransaction(payment) && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
            <span
              className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 uppercase tracking-wider"
              title="PayPal's transaction_id: what you search for in the PayPal dashboard. PayPal documents that a transaction ID is not unique in the reporting system, so it can cover more than one row."
            >
              PayPal transaction ID
            </span>
            <span className="font-mono text-zinc-400 break-all">
              {payment.transactionId}
            </span>
            {payment.eventCode && (
              <span
                className="font-mono text-zinc-400"
                title="transaction_event_code: what this particular row records, and the field that tells two rows sharing a transaction_id apart."
              >
                · event {payment.eventCode}
              </span>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
          <span
            className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 uppercase tracking-wider"
            title="PayPal Emulator's key for this row: what addresses it in PayPal Emulator's URLs and database. It is not a PayPal id; never send it to a PayPal API."
          >
            PayPal Emulator row key
          </span>
          <span className="font-mono text-zinc-400 break-all">
            {payment.id}
          </span>
          <CopyButton text={payment.id} label="Copy PayPal Emulator row key" />
        </div>
        <p className="text-sm text-zinc-400">
          {fmtDateTimeMedium(payment.createdAt)}
          {" · "}
          {payment.customer ? (
            <Link
              href={`/dashboard/customers/${encodeURIComponent(payment.customer)}`}
              className="text-zinc-400 hover:text-blue-400 transition-colors"
            >
              {payment.customer}
            </Link>
          ) : (
            customerLabelFor(payment)
          )}
          {isPaymentTransaction(payment) && payment.paypalReferenceId && (
            <>
              {" · "}
              <span
                className="font-mono text-zinc-400"
                title={`PayPal reported this row's related resource as paypal_reference_id_type ${payment.paypalReferenceType ?? "(none)"}`}
              >
                {REFERENCE_LABELS[payment.paypalReferenceType ?? ""] ?? "ref"}{" "}
                {payment.paypalReferenceId}
              </span>
            </>
          )}
        </p>
        {isOrder(payment) && showActions && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
            <span
              className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 uppercase tracking-wider"
              title="The same Orders v2 lifecycle actions the Payments table offers for this order"
            >
              Actions
            </span>
            <PaymentActions
              paymentId={payment.id}
              status={payment.status}
              intent={payment.intent}
              amount={payment.amount}
              refundedAmount={payment.refundedAmount}
              offline={offline}
              source={payment.source}
            />
          </div>
        )}
      </div>

      <UrlTabs
        label="Payment views"
        idPrefix="payment"
        tabs={tabLinks(href, RESOURCE_TABS)}
        selected={tab}
        panelClassName="flex flex-col gap-8"
      >
        {tab === "json" ? (
          <ResourceJsonTab read={read} id={paypalId} offline={offline} />
        ) : tab === "logs" ? (
          // The calls that produced this record. The other half of the link
          // the Requests page's Correlation panel offers: from a call to a
          // payment, and from a payment back to the calls. A reporting row
          // lists the calls that named its transaction id as the row and as
          // the capture, authorization or refund its JSON tab reads, so the
          // GET that tab shows is listed here too.
          <ResourceLogs
            id={paypalId}
            kinds={
              paypalKind === "order" ? ["order"] : ["transaction", read.kind]
            }
          />
        ) : tab === "events" ? (
          <PaymentEvents id={paypalId} offline={offline} />
        ) : (
          <>
            {/* Stats */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <StatCard
                label="Amount"
                value={fmtCurrency(payment.amount, payment.currency)}
                sub={
                  payment.fee != null && payment.fee !== 0
                    ? `PayPal fee ${fmtCurrency(Math.abs(payment.fee), payment.currency)}`
                    : payment.status === "COMPLETED"
                      ? // "Captured" is order language — a successful reporting row
                        // (status S) is not necessarily a capture.
                        isOrder(payment)
                        ? "Captured"
                        : "Reported successful"
                      : payment.status.toLowerCase()
                }
              />
              {isOrder(payment) ? (
                <StatCard
                  label="Intent"
                  value={payment.intent}
                  sub={
                    payment.intent === "CAPTURE"
                      ? "Charge immediately"
                      : "Authorize then capture"
                  }
                />
              ) : (
                // A reporting row has no intent — say what the record IS instead of
                // showing a value PayPal never sent.
                <StatCard
                  label="Type"
                  value="Transaction"
                  sub="Reported by Transaction Search: no order intent"
                />
              )}
              {/* The email's local part, with the whole address beneath it; with no
            email, the same label the Payments list shows and nothing under
            it (#552). */}
              <StatCard
                label="Customer"
                value={
                  payment.customer
                    ? (payment.customer.split("@")[0] ?? payment.customer)
                    : customerLabelFor(payment)
                }
                sub={payment.customer || undefined}
              />
            </div>

            {/* Timeline */}
            <section>
              <SectionLabel className="mb-4">Payment timeline</SectionLabel>

              {payment.timeline.length === 0 ? (
                <EmptyPanel
                  message="No timeline events yet."
                  hint="Sync your PayPal data to populate the timeline."
                />
              ) : (
                <EventTimeline
                  events={payment.timeline}
                  idPrefix="payment-timeline"
                />
              )}
            </section>
            {/* The calls lived under the timeline before #1223; say where
                they went, so a developer who looks for them here finds them. */}
            <p className="text-xs text-zinc-400">
              The API calls that named this payment are on the{" "}
              <Link
                href={`${href}?tab=logs`}
                className="text-blue-400 underline-offset-2 hover:text-blue-300 hover:underline"
              >
                Logs tab
              </Link>
              .
            </p>
          </>
        )}
      </UrlTabs>
    </div>
  );
}

/**
 * The Events tab: the deliveries that named the payment's PayPal id, the
 * ones its timeline draws, as a list that links each to the Webhooks
 * drawer.
 */
async function PaymentEvents({
  id,
  offline,
}: {
  id: string;
  offline: boolean;
}) {
  const { deliveries, total } = await getDeliveriesNaming([id], EVENTS_SHOWN);
  return (
    <DeliveryList
      deliveries={deliveries}
      total={total}
      emptyHint={
        offline
          ? "Approve or capture this order, and the events the emulator sends land here."
          : SANDBOX_DELIVERIES_HINT
      }
      headingId="payment-events-title"
    />
  );
}
