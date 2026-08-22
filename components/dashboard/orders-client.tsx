"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import type { OrderWithTimeline, OrderTimelineEvent } from "@/types";
import {
  fmtCurrency,
  fmtDateTimeMedium,
  fmtTimeWithSeconds,
} from "@/lib/format";
import { IconChevron } from "@/components/ui/icons";
import { EmptyRow } from "@/components/ui/empty-state";
import { MissingRecordNotice } from "@/components/ui/missing-record-notice";
import { OrderActions } from "@/components/dashboard/order-actions";
import { OrdersFilter } from "@/components/dashboard/orders-filter";
import { Pagination } from "@/components/ui/pagination";

// ─── Timeline dot colors ──────────────────────────────────────────────────────

const TIMELINE_DOT: Record<OrderTimelineEvent["type"], string> = {
  info: "bg-zinc-500",
  success: "bg-green-400",
  error: "bg-red-400",
  webhook: "bg-blue-400",
};

const TIMELINE_LABEL: Record<OrderTimelineEvent["type"], string> = {
  info: "text-zinc-400",
  success: "text-green-400",
  error: "text-red-400",
  webhook: "text-blue-400",
};

// ─── Timeline ─────────────────────────────────────────────────────────────────

function OrderTimeline({ events }: { events: OrderTimelineEvent[] }) {
  return (
    <div className="px-5 pb-5 pt-3">
      <div className="rounded-lg border border-zinc-800 bg-zinc-950 p-4">
        <p className="mb-4 text-xs font-semibold uppercase tracking-widest text-zinc-500">
          Payment timeline
        </p>
        <div className="space-y-0">
          {events.map((ev, i) => (
            <div key={i} className="flex items-start gap-3">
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
                  <span
                    className={`text-xs font-medium ${TIMELINE_LABEL[ev.type]}`}
                  >
                    {ev.label}
                  </span>
                  <span className="flex-shrink-0 font-mono text-xs text-zinc-500">
                    {fmtTimeWithSeconds(ev.timestamp)}
                  </span>
                </div>
                {ev.detail && (
                  <p className="mt-0.5 font-mono text-xs text-zinc-500">
                    {ev.detail}
                  </p>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

interface Props {
  orders: OrderWithTimeline[];
  /** Total orders across all pages. */
  total: number;
  page: number;
  pageSize: number;
  /** Order id that no longer exists — shown as a notice (from ?missing=). */
  missingId?: string | null;
  /** Active URL filters, preserved by pagination links. */
  filters: { q?: string; from?: string; to?: string };
  offline: boolean;
  /** True when rows come from a real Transaction Search sync — the page then
   * says so instead of calling reporting rows "orders". */
  synced: boolean;
  /** Hide money actions for the static pre-sync sample view. */
  showActions: boolean;
}

export function OrdersClient({
  orders,
  total,
  page,
  pageSize,
  missingId = null,
  filters,
  offline,
  synced,
  showActions,
}: Props) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const hasFilters = !!(filters.q || filters.from || filters.to);
  const filterParams: Record<string, string> = {
    ...(filters.q ? { q: filters.q } : {}),
    ...(filters.from ? { from: filters.from } : {}),
    ...(filters.to ? { to: filters.to } : {}),
  };

  function toggle(id: string) {
    setExpandedId((prev) => (prev === id ? null : id));
  }

  return (
    <div className="flex flex-col gap-6 p-8">
      {/* Page header */}
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-xl font-semibold text-zinc-50">Payments</h1>
          <p className="mt-1 text-sm text-zinc-500">
            {synced
              ? "Transactions reported by PayPal Transaction Search. Ids are transaction/capture ids — the PayPal order id is shown when PayPal reports one."
              : "One-off payment orders across your integration."}
          </p>
        </div>
        <Link
          href="/dashboard/sandbox"
          className="rounded-md border border-zinc-700 bg-zinc-800 px-4 py-2 text-sm text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-700 hover:text-zinc-50"
          title="Create and capture a test order on the Sandbox page"
        >
          Test a payment →
        </Link>
      </div>

      {missingId && <MissingRecordNotice id={missingId} />}

      {/* Search + date filters */}
      <OrdersFilter
        initialQ={filters.q ?? ""}
        initialFrom={filters.from ?? ""}
        initialTo={filters.to ?? ""}
      />

      {/* Table */}
      <div className="rounded-lg border border-zinc-800 bg-zinc-900">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-zinc-800">
                <th className="w-8 px-3 py-3.5" />
                <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                  ID
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                  Customer
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                  Intent
                </th>
                <th className="px-5 py-3.5 text-right font-medium text-zinc-500">
                  Amount
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                  Status
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                  Date
                </th>
                {showActions && (
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                    Actions
                  </th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {orders.length === 0 && (
                <EmptyRow
                  colSpan={showActions ? 8 : 7}
                  message={
                    hasFilters
                      ? "No payments match your filters."
                      : "No payments yet."
                  }
                  hint={
                    hasFilters
                      ? "Adjust the search or date range, or clear the filters."
                      : "Create one from the Sandbox page or sync your PayPal data."
                  }
                />
              )}
              {orders.map((order) => {
                const isOpen = expandedId === order.id;
                return (
                  <Fragment key={order.id}>
                    <tr
                      className={`cursor-pointer transition-colors ${
                        isOpen ? "bg-zinc-800/60" : "hover:bg-zinc-800/40"
                      }`}
                      onClick={() => toggle(order.id)}
                    >
                      <td className="px-3 py-4">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggle(order.id);
                          }}
                          aria-expanded={isOpen}
                          aria-label={`${isOpen ? "Collapse" : "Expand"} timeline for order ${order.id}`}
                          className="rounded p-1 text-zinc-500 transition-colors hover:text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
                        >
                          <IconChevron open={isOpen} />
                        </button>
                      </td>
                      <td className="px-5 py-4">
                        <Link
                          href={`/dashboard/orders/${order.id}`}
                          onClick={(e) => e.stopPropagation()}
                          className="font-mono text-xs font-medium text-zinc-300 hover:text-blue-400 transition-colors"
                          title={order.id}
                        >
                          {order.id.length > 20
                            ? `${order.id.slice(0, 10)}…${order.id.slice(-6)}`
                            : order.id}
                        </Link>
                        {order.paypalOrderId && (
                          <p
                            className="mt-0.5 font-mono text-[10px] text-zinc-500"
                            title={`PayPal order ${order.paypalOrderId}`}
                          >
                            order {order.paypalOrderId}
                          </p>
                        )}
                      </td>
                      <td className="px-5 py-4">
                        <Link
                          href={`/dashboard/customers/${encodeURIComponent(order.customer)}`}
                          onClick={(e) => e.stopPropagation()}
                          className="text-zinc-400 hover:text-blue-400 transition-colors"
                          title={order.customer}
                        >
                          {order.customerName ?? order.customer}
                        </Link>
                      </td>
                      <td className="px-5 py-4">
                        <span className="font-mono text-xs text-zinc-500">
                          {order.intent}
                        </span>
                      </td>
                      <td className="px-5 py-4 text-right font-mono font-medium text-zinc-200">
                        {fmtCurrency(order.amount, order.currency)}
                        {order.status === "PARTIALLY_REFUNDED" &&
                          order.refundedAmount != null && (
                            <p className="mt-0.5 text-[10px] font-normal text-zinc-500">
                              {fmtCurrency(
                                order.refundedAmount,
                                order.currency,
                              )}{" "}
                              refunded
                            </p>
                          )}
                      </td>
                      <td className="px-5 py-4">
                        <Badge status={order.status} />
                      </td>
                      <td className="px-5 py-4 text-xs text-zinc-500">
                        {fmtDateTimeMedium(order.createdAt)}
                      </td>
                      {showActions && (
                        <td className="px-5 py-4">
                          <OrderActions
                            orderId={order.id}
                            status={order.status}
                            intent={order.intent}
                            amount={order.amount}
                            refundedAmount={order.refundedAmount}
                            offline={offline}
                          />
                        </td>
                      )}
                    </tr>

                    {/* Expanded timeline */}
                    {isOpen && (
                      <tr className="bg-zinc-900/80">
                        <td colSpan={showActions ? 8 : 7} className="p-0">
                          {order.timeline.length > 0 ? (
                            <OrderTimeline events={order.timeline} />
                          ) : (
                            <p className="px-5 py-4 text-xs text-zinc-500">
                              No timeline events available.
                            </p>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>

        <Pagination
          page={page}
          pageSize={pageSize}
          total={total}
          basePath="/dashboard/orders"
          label={hasFilters ? "matching payments" : "payments"}
          hint="click a row to expand its timeline"
          extraParams={filterParams}
        />
      </div>
    </div>
  );
}
