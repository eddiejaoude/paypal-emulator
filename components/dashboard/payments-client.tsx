"use client";

import { Fragment, useId, useState } from "react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import {
  customerLabelFor,
  isOrder,
  isPaymentTransaction,
  OBSERVED_PAYMENT_SOURCES,
  paypalIdFor,
} from "@/types";
import type { PaymentWithTimeline, PaymentTimelineEvent } from "@/types";
import {
  fmtCurrency,
  fmtDateTimeMedium,
  fmtTimeWithSeconds,
} from "@/lib/format";
import { paymentTimelineKey, withKeys } from "@/lib/list-keys";
import { IconChevron } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { EmptyRow, NoActions } from "@/components/ui/empty-state";
import { MissingRecordNotice } from "@/components/ui/missing-record-notice";
import { PaymentActions } from "@/components/dashboard/payment-actions";
import { PaymentsFilter } from "@/components/dashboard/payments-filter";
import type { TransactionSearchFilters } from "@/lib/transaction-filters";
import { Pagination } from "@/components/ui/pagination";
import { RovingRow, RovingRowsProvider } from "@/components/ui/roving-rows";
import { SectionLabel } from "@/components/ui/section-label";
import { MoneyCell } from "@/components/ui/money-cell";
import { PaymentProvenanceChip } from "@/components/dashboard/payment-provenance";

// ─── Reference types ──────────────────────────────────────────────────────────
//
// What paypal_reference_id_type means, spelled out for the row sub-line. An
// unknown code falls back to a neutral "ref" rather than being called an order.

const REFERENCE_LABELS: Record<string, string> = {
  ODR: "order",
  TXN: "transaction",
  SUB: "subscription",
  PAP: "pre-approved payment",
};

/** Keep a long id readable in a table cell; the full value stays in `title`. */
function shorten(id: string): string {
  return id.length > 20 ? `${id.slice(0, 10)}…${id.slice(-6)}` : id;
}

// ─── Timeline dot colors ──────────────────────────────────────────────────────

const TIMELINE_DOT: Record<PaymentTimelineEvent["type"], string> = {
  info: "bg-zinc-500",
  success: "bg-green-400",
  error: "bg-red-400",
  webhook: "bg-blue-400",
};

const TIMELINE_LABEL: Record<PaymentTimelineEvent["type"], string> = {
  info: "text-zinc-400",
  success: "text-green-400",
  error: "text-red-400",
  webhook: "text-blue-400",
};

// ─── Timeline ─────────────────────────────────────────────────────────────────

function PaymentTimeline({ events }: { events: PaymentTimelineEvent[] }) {
  // Several rows can be expanded at once, so each timeline's detail ids
  // carry their own prefix.
  const idPrefix = useId();
  return (
    <div className="px-5 pb-5 pt-3">
      <div className="rounded-lg border border-zinc-800 bg-zinc-950 p-4">
        <SectionLabel as="p" className="mb-4">
          Payment timeline
        </SectionLabel>
        <div className="space-y-0">
          {withKeys(events, paymentTimelineKey).map(({ key, row: ev }, i) => {
            // Every webhook entry reads "Webhook fired", so its link is
            // described by its detail line to tell one delivery from the next.
            const detailId = `${idPrefix}-detail-${i}`;
            const labelClass = `text-xs font-medium ${TIMELINE_LABEL[ev.type]}`;
            return (
              <div key={key} className="flex items-start gap-3">
                {/* Dot + connector */}
                <div className="flex flex-col items-center">
                  <div
                    className={`mt-0.5 h-2 w-2 flex-shrink-0 rounded-full ${TIMELINE_DOT[ev.type]}`}
                  />
                  {i < events.length - 1 && (
                    <div
                      className="w-px flex-1 bg-zinc-800 mt-1"
                      style={{ minHeight: "28px" }}
                    />
                  )}
                </div>

                {/* Text */}
                <div className="flex-1 min-w-0 pb-4">
                  <div className="flex items-baseline justify-between gap-4">
                    {ev.href ? (
                      // py/-my: a 24px tall target without moving the row.
                      <Link
                        href={ev.href}
                        aria-describedby={ev.detail ? detailId : undefined}
                        className={`${labelClass} -my-1 rounded-sm py-1 transition-colors hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500`}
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
                      className="mt-0.5 font-mono text-xs text-zinc-400"
                    >
                      {ev.detail}
                    </p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

interface Props {
  payments: PaymentWithTimeline[];
  /** Total payments across all pages. */
  total: number;
  page: number;
  pageSize: number;
  /** Highest page the current count actually has, ≥ 1 even when empty. */
  lastPage: number;
  /** The date filter ends before it starts — nothing can match, by shape. */
  rangeReversed: boolean;
  /** Payment id that no longer exists — shown as a notice (from ?missing=). */
  missingId?: string | null;
  /** Active URL filters, preserved by pagination links. */
  filters: { q?: string; from?: string; to?: string };
  offline: boolean;
  /** True when rows come from a real Transaction Search sync — the page then
   * says so instead of calling reporting rows "orders". */
  synced: boolean;
  /** Hide money actions for the static pre-sync sample view. */
  showActions: boolean;
  /**
   * Why an unfiltered empty table is empty, from lib/sync-status: on PayPal's
   * sandbox that is either "nothing synced yet" or "the last sync returned
   * nothing", and the two are indistinguishable from the row count alone.
   * `null` on the emulator, where the page's own first-run copy is right.
   */
  emptyHint: string | null;
  /** The Transaction Search filters the next sync will send to PayPal. */
  syncFilters: TransactionSearchFilters;
  /** Currencies present in the stored rows, offered in the currency filter. */
  currencies: string[];
}

export function PaymentsClient({
  payments,
  total,
  page,
  pageSize,
  lastPage,
  rangeReversed,
  missingId = null,
  filters,
  offline,
  synced,
  showActions,
  emptyHint,
  syncFilters,
  currencies,
}: Props) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const hasFilters = !!(filters.q || filters.from || filters.to);
  const filterParams: Record<string, string> = {
    ...(filters.q ? { q: filters.q } : {}),
    ...(filters.from ? { from: filters.from } : {}),
    ...(filters.to ? { to: filters.to } : {}),
  };

  /**
   * An observation is a real row even before a sync has ever succeeded: the
   * recording proxy wrote it from PayPal's own answer. `showActions` is
   * false on a sandbox app whose transactions sync has not succeeded (a
   * fresh app, or one refused 403 for want of Transaction Search), and that
   * used to hide the whole Actions column, so the row PayPal Emulator owns outright
   * was the one row with no way to remove it (#339).
   */
  const actionsColumn =
    showActions ||
    payments.some((payment) =>
      OBSERVED_PAYMENT_SOURCES.includes(payment.source),
    );

  /** Back to the first page, keeping whatever filters are in play. */
  const filterQuery = new URLSearchParams(filterParams).toString();
  const firstPageHref = filterQuery
    ? `/dashboard/payments?${filterQuery}`
    : "/dashboard/payments";

  // Which "nothing here" this is. Order matters: a reversed range and a page
  // past the last one are faults in the REQUEST, each with its own way out,
  // so neither may fall through to the generic no-match copy — and none of
  // the three may read as the first-run "you have no payments yet" state,
  // which is a claim about the integration.
  const pageOutOfRange = total > 0 && page > lastPage;
  const noun = `${hasFilters ? "matching " : ""}${total === 1 ? "payment" : "payments"}`;
  const empty: { message: string; hint: React.ReactNode } = rangeReversed
    ? {
        message: "The date range is reversed.",
        hint: `“From” (${filters.from}) is later than “to” (${filters.to}). Swap the two dates to see results.`,
      }
    : pageOutOfRange
      ? {
          message: `Page ${page} doesn't exist: there are ${total} ${noun} across ${lastPage} ${lastPage === 1 ? "page" : "pages"}.`,
          hint: (
            <Link
              href={firstPageHref}
              className="text-blue-400 underline underline-offset-2 hover:text-blue-300"
            >
              Go to page 1
            </Link>
          ),
        }
      : hasFilters
        ? {
            message: "No payments match your filters.",
            hint: "Adjust the search or date range, or clear the filters.",
          }
        : {
            message: "No payments yet.",
            hint:
              emptyHint ??
              "Create one from the Test Lab or sync your PayPal data.",
          };

  function toggle(id: string) {
    setExpandedId((prev) => (prev === id ? null : id));
  }

  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8">
      {/* Page header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold text-zinc-50">Payments</h1>
          <p className="mt-1 text-sm text-zinc-400">
            {synced
              ? "Reporting records from PayPal Transaction Search, each classified by its own transaction event code, plus any order PayPal Emulator observed before PayPal reported it. PayPal documents that a transaction ID is not unique across these rows, so PayPal Emulator keys every row itself and shows the event code alongside."
              : "One-off payments across your integration."}
          </p>
        </div>
        <Link
          href="/dashboard/sandbox"
          className="self-start flex-shrink-0 rounded-md border border-zinc-700 bg-zinc-800 px-4 py-2 text-sm text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-700 hover:text-zinc-50"
          title="Create and capture a test order in the Test Lab"
        >
          Test a payment →
        </Link>
      </div>

      {missingId && <MissingRecordNotice id={missingId} />}

      {/* Search + date filters */}
      <PaymentsFilter
        initialQ={filters.q ?? ""}
        initialFrom={filters.from ?? ""}
        initialTo={filters.to ?? ""}
        syncFilters={syncFilters}
        currencies={currencies}
      />

      {/* Table */}
      <div className="rounded-lg border border-zinc-800 bg-zinc-900">
        {/* @container: the expanded timeline below sizes itself to this
            scroll port (100cqw) instead of the wide table, so it reads
            without horizontal scrolling. */}
        <div className="@container overflow-x-auto">
          <table className="w-full min-w-[52rem] text-sm">
            <thead>
              <tr className="border-b border-zinc-800">
                {/* Named for a screen reader only: the chevron in each row
                    already says what it does, so the visible header stays
                    empty, but an unnamed column is announced as nothing
                    (axe empty-table-header, #514). */}
                <th className="w-8 px-3 py-3.5">
                  <span className="sr-only">Timeline</span>
                </th>
                <th
                  className="px-5 py-3.5 text-left font-medium text-zinc-400"
                  title="PayPal's id: an order id, or a reporting row's transaction_id. Follow the link for PayPal Emulator's row key."
                >
                  PayPal ID
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Customer
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Type
                </th>
                <th className="px-5 py-3.5 text-right font-medium text-zinc-400">
                  Amount
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Status
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Date
                </th>
                {actionsColumn && (
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                    Actions
                  </th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {payments.length === 0 && (
                <EmptyRow
                  colSpan={actionsColumn ? 8 : 7}
                  message={empty.message}
                  hint={empty.hint}
                />
              )}
              <RovingRowsProvider count={payments.length}>
                {payments.map((payment, i) => {
                  const isOpen = expandedId === payment.id;
                  return (
                    <Fragment key={payment.id}>
                      <RovingRow
                        index={i}
                        onOpen={() => toggle(payment.id)}
                        label={`Payment ${paypalIdFor(payment)}`}
                        className={`transition-colors ${
                          isOpen ? "bg-zinc-800/60" : "hover:bg-zinc-800/40"
                        }`}
                      >
                        <td className="px-3 py-4">
                          <Button
                            variant="ghost"
                            size="none"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggle(payment.id);
                            }}
                            aria-expanded={isOpen}
                            // PayPal's id first (what the developer reads),
                            // then the row key — two rows CAN share a
                            // transaction_id, and identical labels would make
                            // them indistinguishable to a screen reader.
                            aria-label={`${isOpen ? "Collapse" : "Expand"} timeline for payment ${paypalIdFor(payment)}, PayPal Emulator row ${payment.id}`}
                            className="h-11 w-11 rounded sm:h-auto sm:w-auto sm:p-1"
                          >
                            <IconChevron open={isOpen} />
                          </Button>
                        </td>
                        <td className="px-5 py-4">
                          {/* The link TEXT is PayPal's id — the one a developer
                            recognises — while the href carries PayPal Emulator's row
                            key, which is what actually addresses this row. */}
                          <Link
                            href={`/dashboard/payments/${encodeURIComponent(payment.id)}`}
                            onClick={(e) => e.stopPropagation()}
                            className="font-mono text-xs font-medium text-zinc-300 hover:text-blue-400 transition-colors"
                            title={
                              isPaymentTransaction(payment)
                                ? `PayPal transaction_id ${payment.transactionId} · PayPal Emulator row ${payment.id}`
                                : payment.id
                            }
                          >
                            {shorten(paypalIdFor(payment))}
                          </Link>
                          {isPaymentTransaction(payment) &&
                            payment.eventCode && (
                              <p
                                className="mt-0.5 font-mono text-[10px] text-zinc-400"
                                title={`transaction_event_code ${payment.eventCode}: PayPal's five-digit classification of what this row records. Where a transaction_id covers more than one row, this is what tells them apart.`}
                              >
                                event {payment.eventCode}
                              </p>
                            )}
                          {isPaymentTransaction(payment) &&
                            payment.paypalReferenceId && (
                              <p
                                className="mt-0.5 font-mono text-[10px] text-zinc-400"
                                title={`PayPal ${REFERENCE_LABELS[payment.paypalReferenceType ?? ""] ?? "reference"} ${payment.paypalReferenceId}`}
                              >
                                {REFERENCE_LABELS[
                                  payment.paypalReferenceType ?? ""
                                ] ?? "ref"}{" "}
                                {payment.paypalReferenceId}
                              </p>
                            )}
                        </td>
                        <td className="px-5 py-4">
                          {payment.customer ? (
                            <Link
                              href={`/dashboard/customers/${encodeURIComponent(payment.customer)}`}
                              onClick={(e) => e.stopPropagation()}
                              className="text-zinc-400 hover:text-blue-400 transition-colors"
                              title={payment.customer}
                            >
                              {customerLabelFor(payment)}
                            </Link>
                          ) : (
                            <span className="text-zinc-400">
                              {customerLabelFor(payment)}
                            </span>
                          )}
                        </td>
                        <td className="px-5 py-4">
                          {isOrder(payment) ? (
                            <span className="font-mono text-xs text-zinc-400">
                              Order · {payment.intent}
                            </span>
                          ) : (
                            <span
                              className="font-mono text-xs text-zinc-400"
                              title="A Transaction Search reporting row: PayPal reports no intent for one"
                            >
                              Transaction
                            </span>
                          )}
                        </td>
                        <MoneyCell>
                          {fmtCurrency(payment.amount, payment.currency)}
                          {payment.status === "PARTIALLY_REFUNDED" &&
                            payment.refundedAmount != null && (
                              <p className="mt-0.5 text-[10px] font-normal text-zinc-400">
                                {fmtCurrency(
                                  payment.refundedAmount,
                                  payment.currency,
                                )}{" "}
                                refunded
                              </p>
                            )}
                        </MoneyCell>
                        <td className="px-5 py-4">
                          <Badge status={payment.status} />
                          {/* Sibling, not a wrapper: a ledger row renders the
                              bare Badge exactly as it did before, so nothing
                              about the cell moves when the chip is absent. */}
                          <PaymentProvenanceChip
                            source={payment.source}
                            className="ml-2 align-middle"
                          />
                        </td>
                        <td className="px-5 py-4 text-xs text-zinc-400">
                          {fmtDateTimeMedium(payment.createdAt)}
                        </td>
                        {actionsColumn && (
                          <td className="px-5 py-4">
                            {isOrder(payment) &&
                            (showActions ||
                              OBSERVED_PAYMENT_SOURCES.includes(
                                payment.source,
                              )) ? (
                              <PaymentActions
                                paymentId={payment.id}
                                status={payment.status}
                                intent={payment.intent}
                                amount={payment.amount}
                                refundedAmount={payment.refundedAmount}
                                offline={offline}
                                source={payment.source}
                              />
                            ) : (
                              // No lifecycle actions for a reporting row: its
                              // id is a transaction_id, not necessarily a
                              // capture id, so PayPal Emulator never sends it to order
                              // or capture endpoints (the server actions
                              // refuse it too). The same word every other
                              // inert row in this column shows, plus why.
                              <NoActions reason="A Transaction Search reporting row. PayPal Emulator drives the Orders v2 lifecycle only, so manage this payment from your PayPal account." />
                            )}
                          </td>
                        )}
                      </RovingRow>

                      {/* Expanded timeline */}
                      {isOpen && (
                        <tr className="bg-zinc-900/80">
                          <td colSpan={actionsColumn ? 8 : 7} className="p-0">
                            <div className="sticky left-0 w-[100cqw]">
                              {payment.timeline.length > 0 ? (
                                <PaymentTimeline events={payment.timeline} />
                              ) : (
                                <p className="px-5 py-4 text-xs text-zinc-400">
                                  No timeline events available.
                                </p>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </RovingRowsProvider>
            </tbody>
          </table>
        </div>

        <Pagination
          page={page}
          pageSize={pageSize}
          total={total}
          basePath="/dashboard/payments"
          label={hasFilters ? "matching payments" : "payments"}
          hint="click a row to expand its timeline"
          extraParams={filterParams}
        />
      </div>
    </div>
  );
}
