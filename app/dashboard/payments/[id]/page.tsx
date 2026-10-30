import type { Metadata } from "next";
import { redirect } from "next/navigation";
import Link from "next/link";
import { ButtonLink } from "@/components/ui/button";
import {
  countPaymentsForTransactionId,
  getPaymentWithTimeline,
} from "@/lib/paypal";
import {
  fmtCurrency,
  fmtDateTimeMedium,
  fmtTimeWithSeconds,
  httpStatusClass,
} from "@/lib/format";
import {
  countApiLogsForResource,
  getApiLogSummariesForResource,
} from "@/lib/api-log-store";
import { NO_CALLS_FOR_ID, type ResourceKind } from "@/lib/request-correlation";
import { InspectJourneyLink } from "@/components/dashboard/inspect-journey-link";
import { paymentTimelineKey, withKeys } from "@/lib/list-keys";
import { Badge } from "@/components/ui/badge";
import { StatCard } from "@/components/ui/stat-card";
import { EmptyPanel } from "@/components/ui/empty-state";
import {
  customerLabelFor,
  isOrder,
  isPaymentTransaction,
  OBSERVED_PAYMENT_SOURCES,
  paypalIdFor,
} from "@/types";
import type { PaymentTimelineEvent } from "@/types";
import { CopyButton } from "@/components/ui/copy-button";
import { PaymentActions } from "@/components/dashboard/payment-actions";
import { isOffline } from "@/lib/env";
import { hasSyncedTransactions } from "@/lib/sync-store";
import { SectionLabel } from "@/components/ui/section-label";
import { PaymentProvenanceChip } from "@/components/dashboard/payment-provenance";

interface PageProps {
  params: Promise<{ id: string }>;
}

/**
 * Recorded calls listed beside the timeline. A bound, not a page: the whole
 * set is one link away on the Requests page, which paginates it.
 */
const CORRELATED_CALLS_SHOWN = 5;

// ─── Reference types ──────────────────────────────────────────────────────────

/** paypal_reference_id_type, spelled out. Unknown codes stay neutral. */
const REFERENCE_LABELS: Record<string, string> = {
  ODR: "order",
  TXN: "transaction",
  SUB: "subscription",
  PAP: "pre-approved payment",
};

// ─── Timeline colors ──────────────────────────────────────────────────────────

const TIMELINE_DOT: Record<PaymentTimelineEvent["type"], string> = {
  info: "bg-zinc-500",
  success: "bg-green-400",
  error: "bg-red-400",
  webhook: "bg-blue-400",
};

const TIMELINE_LABEL: Record<PaymentTimelineEvent["type"], string> = {
  info: "text-zinc-300",
  success: "text-green-400",
  error: "text-red-400",
  webhook: "text-blue-400",
};

const TIMELINE_DETAIL: Record<PaymentTimelineEvent["type"], string> = {
  info: "text-zinc-400",
  success: "text-zinc-400",
  error: "text-zinc-400",
  webhook: "text-zinc-400",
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

export default async function PaymentDetailPage({ params }: PageProps) {
  const { id } = await params;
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

  // Same rule as the table: money actions belong to real records only, so the
  // static pre-sync sample rows (credentials set, never synced) get none.
  // Without this the detail page offered LESS than the row that linked to it.
  //
  // An observation is exempt, and has to be: the recording proxy wrote it
  // from PayPal's own answer, so it is real before any sync has succeeded,
  // and Remove is the one action it has (#339).
  // The recorded calls that named this payment's PayPal id, alongside the
  // two action gates. Correlated by that id AND what kind of resource this
  // page is about: the id is the value the proxy saw in a path or a response
  // body, so the link is evidence rather than a match on amount or time
  // (issue #283 item 14), and the kind is what keeps an Orders v2 record and
  // a Transaction Search row apart when their ids collide. Matching on the
  // id alone listed one capture call on both timelines, which is the merge
  // this item exists to refuse (found in review). The newest few are shown
  // here and the rest are one link away, because this is a timeline page and
  // not a log.
  const paypalKind: ResourceKind = isPaymentTransaction(payment)
    ? "transaction"
    : "order";
  const [offline, synced, calls, callCount] = await Promise.all([
    isOffline(),
    hasSyncedTransactions(),
    getApiLogSummariesForResource(paypalId, paypalKind, CORRELATED_CALLS_SHOWN),
    countApiLogsForResource(paypalId, paypalKind),
  ]);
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
          <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-6">
            <div className="space-y-0">
              {withKeys(payment.timeline, paymentTimelineKey).map(
                ({ key, row: ev }, i) => {
                  // Every webhook entry reads "Webhook fired", so its link is
                  // described by its detail line (the event type and outcome)
                  // to tell one delivery from the next.
                  const detailId = `payment-timeline-detail-${i}`;
                  const labelClass = `text-sm font-medium ${TIMELINE_LABEL[ev.type]}`;
                  return (
                    <div key={key} className="flex items-start gap-4">
                      {/* Dot + connector */}
                      <div className="flex flex-col items-center">
                        <div
                          className={`mt-1 h-2.5 w-2.5 flex-shrink-0 rounded-full ${TIMELINE_DOT[ev.type]}`}
                        />
                        {i < payment.timeline.length - 1 && (
                          <div
                            className="w-px flex-1 bg-zinc-800 mt-1.5"
                            style={{ minHeight: "36px" }}
                          />
                        )}
                      </div>

                      {/* Content */}
                      <div className="flex-1 min-w-0 pb-6">
                        <div className="flex items-baseline justify-between gap-4">
                          {ev.href ? (
                            // py/-my: a 24px tall target without moving the row.
                            <Link
                              href={ev.href}
                              aria-describedby={
                                ev.detail ? detailId : undefined
                              }
                              className={`${labelClass} -my-0.5 rounded-sm py-0.5 transition-colors hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500`}
                            >
                              {ev.label}
                            </Link>
                          ) : (
                            <span className={labelClass}>{ev.label}</span>
                          )}
                          <span className="flex-shrink-0 font-mono text-xs text-zinc-400">
                            {fmtTimeWithSeconds(ev.timestamp)}
                          </span>
                        </div>
                        {ev.detail && (
                          <p
                            id={detailId}
                            className={`mt-1 font-mono text-xs ${TIMELINE_DETAIL[ev.type]}`}
                          >
                            {ev.detail}
                          </p>
                        )}
                      </div>
                    </div>
                  );
                },
              )}
            </div>
          </div>
        )}
      </section>

      {/* The calls that produced this record. The other half of the link the
          Requests page's Correlation panel offers: from a call to a timeline,
          and from a timeline back to the calls. */}
      <section>
        <SectionLabel className="mb-4">Recorded API calls</SectionLabel>

        {calls.length === 0 ? (
          <EmptyPanel
            message={NO_CALLS_FOR_ID}
            hint={
              <>
                Only calls that named{" "}
                <span className="font-mono">{paypalId}</span> in their path or
                response body are listed here, and nothing is matched by amount
                or by time.{" "}
                <ButtonLink
                  href="/docs/api-proxy"
                  variant="link"
                  className="text-blue-400 hover:text-blue-300"
                >
                  Point your app at the recording proxy
                </ButtonLink>{" "}
                and its calls land here.
              </>
            }
          />
        ) : (
          <div className="rounded-lg border border-zinc-800 bg-zinc-900">
            <ul className="divide-y divide-zinc-800">
              {calls.map((call) => (
                <li
                  key={call.id}
                  className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-5 py-3 text-xs"
                >
                  <span className="font-mono font-semibold text-zinc-300">
                    {call.method}
                  </span>
                  <span className="min-w-0 flex-1 font-mono break-all text-zinc-400">
                    {call.path}
                  </span>
                  <span
                    className={`font-mono font-semibold ${call.status === 0 ? "text-red-400" : httpStatusClass(call.status)}`}
                  >
                    {call.status === 0 ? "network error" : call.status}
                  </span>
                  <span className="font-mono text-zinc-400">
                    {fmtTimeWithSeconds(call.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-t border-zinc-800 px-5 py-3">
              <ButtonLink
                href={`/dashboard/requests?resource=${encodeURIComponent(paypalId)}&kind=${paypalKind}`}
                variant="link"
                className="text-xs text-blue-400 hover:text-blue-300"
              >
                {callCount === 1
                  ? "Open the call that named this id"
                  : `Open all ${callCount} calls that named this id`}
              </ButtonLink>
              {/* The list says WHICH calls named this id; the journey says
                  what happened, in order, with the deliveries and handler
                  attempts that named it too (#356, #447). */}
              <InspectJourneyLink id={paypalId} className="text-xs" />
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
