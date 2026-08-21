import { redirect } from "next/navigation";
import Link from "next/link";
import { getOrderWithTimeline } from "@/lib/paypal";
import {
  fmtCurrency,
  fmtDateTimeMedium,
  fmtTimeWithSeconds,
} from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { StatCard } from "@/components/ui/stat-card";
import { EmptyPanel } from "@/components/ui/empty-state";
import type { OrderTimelineEvent } from "@/types";
import { CopyButton } from "@/components/ui/copy-button";

interface PageProps {
  params: Promise<{ id: string }>;
}

// ─── Timeline colors ──────────────────────────────────────────────────────────

const TIMELINE_DOT: Record<OrderTimelineEvent["type"], string> = {
  info: "bg-zinc-500",
  success: "bg-green-400",
  error: "bg-red-400",
  webhook: "bg-blue-400",
};

const TIMELINE_LABEL: Record<OrderTimelineEvent["type"], string> = {
  info: "text-zinc-300",
  success: "text-green-400",
  error: "text-red-400",
  webhook: "text-blue-400",
};

const TIMELINE_DETAIL: Record<OrderTimelineEvent["type"], string> = {
  info: "text-zinc-500",
  success: "text-zinc-500",
  error: "text-zinc-500",
  webhook: "text-zinc-500",
};

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function OrderDetailPage({ params }: PageProps) {
  const { id } = await params;
  const order = await getOrderWithTimeline(id);

  // A sync or mock/real mode switch can remove the record this page shows
  // (samples purged on real sync, real rows wiped by "Load mock data"). The
  // page re-renders in place via router.refresh(), so a 404 would strand the
  // user — send them to the list with a note instead.
  if (!order) redirect(`/dashboard/orders?missing=${encodeURIComponent(id)}`);

  // Truncated ID for display in breadcrumb / header
  const shortId =
    order.id.length > 18
      ? `${order.id.slice(0, 10)}…${order.id.slice(-6)}`
      : order.id;

  return (
    <div className="flex flex-col gap-8 p-8">
      {/* Breadcrumb */}
      <div className="flex items-center gap-2 text-xs text-zinc-500">
        <Link
          href="/dashboard/orders"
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
            {order.id}
          </h1>
          <Badge status={order.status} />
          <CopyButton text={order.id} />
        </div>
        <p className="text-sm text-zinc-500">
          {fmtDateTimeMedium(order.createdAt)}
          {" · "}
          <Link
            href={`/dashboard/customers/${encodeURIComponent(order.customer)}`}
            className="text-zinc-400 hover:text-blue-400 transition-colors"
          >
            {order.customer}
          </Link>
          {order.paypalOrderId && (
            <>
              {" · "}
              <span
                className="font-mono text-zinc-400"
                title="The Orders v2 id PayPal reported for this transaction"
              >
                order {order.paypalOrderId}
              </span>
            </>
          )}
        </p>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatCard
          label="Amount"
          value={fmtCurrency(order.amount, order.currency)}
          sub={
            order.fee != null && order.fee !== 0
              ? `PayPal fee ${fmtCurrency(Math.abs(order.fee), order.currency)}`
              : order.status === "COMPLETED"
                ? "Captured"
                : order.status.toLowerCase()
          }
        />
        <StatCard
          label="Intent"
          value={order.intent}
          sub={
            order.intent === "CAPTURE"
              ? "Charge immediately"
              : "Authorize then capture"
          }
        />
        <StatCard
          label="Customer"
          value={order.customer.split("@")[0]}
          sub={order.customer}
        />
      </div>

      {/* Timeline */}
      <section>
        <h2 className="mb-4 text-xs font-semibold uppercase tracking-widest text-zinc-500">
          Payment timeline
        </h2>

        {order.timeline.length === 0 ? (
          <EmptyPanel
            message="No timeline events yet."
            hint="Sync your PayPal data to populate the timeline."
          />
        ) : (
          <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-6">
            <div className="space-y-0">
              {order.timeline.map((ev, i) => (
                <div key={i} className="flex items-start gap-4">
                  {/* Dot + connector */}
                  <div className="flex flex-col items-center">
                    <div
                      className={`mt-1 h-2.5 w-2.5 flex-shrink-0 rounded-full ${TIMELINE_DOT[ev.type]}`}
                    />
                    {i < order.timeline.length - 1 && (
                      <div
                        className="w-px flex-1 bg-zinc-800 mt-1.5"
                        style={{ minHeight: "36px" }}
                      />
                    )}
                  </div>

                  {/* Content */}
                  <div className="flex-1 min-w-0 pb-6">
                    <div className="flex items-baseline justify-between gap-4">
                      <span
                        className={`text-sm font-medium ${TIMELINE_LABEL[ev.type]}`}
                      >
                        {ev.label}
                      </span>
                      <span className="flex-shrink-0 font-mono text-xs text-zinc-500">
                        {fmtTimeWithSeconds(ev.timestamp)}
                      </span>
                    </div>
                    {ev.detail && (
                      <p
                        className={`mt-1 font-mono text-xs ${TIMELINE_DETAIL[ev.type]}`}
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
    </div>
  );
}
