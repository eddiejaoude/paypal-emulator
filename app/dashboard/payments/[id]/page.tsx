import { redirect } from "next/navigation";
import Link from "next/link";
import { getPaymentWithTimeline } from "@/lib/paypal";
import {
  fmtCurrency,
  fmtDateTimeMedium,
  fmtTimeWithSeconds,
} from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { StatCard } from "@/components/ui/stat-card";
import { EmptyPanel } from "@/components/ui/empty-state";
import { isOrder, isPaymentTransaction } from "@/types";
import type { PaymentTimelineEvent } from "@/types";
import { CopyButton } from "@/components/ui/copy-button";

interface PageProps {
  params: Promise<{ id: string }>;
}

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
  info: "text-zinc-500",
  success: "text-zinc-500",
  error: "text-zinc-500",
  webhook: "text-zinc-500",
};

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function PaymentDetailPage({ params }: PageProps) {
  const { id } = await params;
  const payment = await getPaymentWithTimeline(id);

  // A sync or mock/real mode switch can remove the record this page shows
  // (samples purged on real sync, real rows wiped by "Load mock data"). The
  // page re-renders in place via router.refresh(), so a 404 would strand the
  // user — send them to the list with a note instead.
  if (!payment)
    redirect(`/dashboard/payments?missing=${encodeURIComponent(id)}`);

  // Truncated ID for display in breadcrumb / header
  const shortId =
    payment.id.length > 18
      ? `${payment.id.slice(0, 10)}…${payment.id.slice(-6)}`
      : payment.id;

  return (
    <div className="flex flex-col gap-8 p-8">
      {/* Breadcrumb */}
      <div className="flex items-center gap-2 text-xs text-zinc-500">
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
            {payment.id}
          </h1>
          <Badge status={payment.status} />
          <CopyButton text={payment.id} />
        </div>
        <p className="text-sm text-zinc-500">
          {fmtDateTimeMedium(payment.createdAt)}
          {" · "}
          <Link
            href={`/dashboard/customers/${encodeURIComponent(payment.customer)}`}
            className="text-zinc-400 hover:text-blue-400 transition-colors"
          >
            {payment.customer}
          </Link>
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
            sub="Reported by Transaction Search — no order intent"
          />
        )}
        <StatCard
          label="Customer"
          value={payment.customer.split("@")[0]}
          sub={payment.customer}
        />
      </div>

      {/* Timeline */}
      <section>
        <h2 className="mb-4 text-xs font-semibold uppercase tracking-widest text-zinc-500">
          Payment timeline
        </h2>

        {payment.timeline.length === 0 ? (
          <EmptyPanel
            message="No timeline events yet."
            hint="Sync your PayPal data to populate the timeline."
          />
        ) : (
          <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-6">
            <div className="space-y-0">
              {payment.timeline.map((ev, i) => (
                <div key={i} className="flex items-start gap-4">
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
