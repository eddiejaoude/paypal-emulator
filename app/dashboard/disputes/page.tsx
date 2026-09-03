import Link from "next/link";
import { getDisputes } from "@/lib/dispute-store";
import { listPayments } from "@/lib/paypal";
import { isOffline } from "@/lib/env";
import { fmtCurrency, fmtDateTimeMedium } from "@/lib/format";
import { DisputeActions } from "@/components/dashboard/dispute-actions";
import { SimulateDisputeForm } from "@/components/dashboard/simulate-dispute";
import { EmptyRow } from "@/components/ui/empty-state";
import { isOrder } from "@/types";
import type { Dispute } from "@/types";

const REASON_LABELS: Record<Dispute["reason"], string> = {
  MERCHANDISE_OR_SERVICE_NOT_RECEIVED: "Item not received",
  MERCHANDISE_OR_SERVICE_NOT_AS_DESCRIBED: "Not as described",
  UNAUTHORISED: "Unauthorised",
  CREDIT_NOT_PROCESSED: "Credit not processed",
  DUPLICATE_TRANSACTION: "Duplicate transaction",
  INCORRECT_AMOUNT: "Incorrect amount",
  OTHER: "Other",
};

function StatusChip({ dispute }: { dispute: Dispute }) {
  if (dispute.status === "RESOLVED") {
    const buyerWon = dispute.outcome === "RESOLVED_BUYER_FAVOUR";
    return (
      <span
        className={`rounded border px-2 py-0.5 text-[11px] font-medium ${
          buyerWon
            ? "border-amber-900/50 bg-amber-950/40 text-amber-400"
            : "border-green-900/50 bg-green-950/40 text-green-400"
        }`}
        title={
          buyerWon
            ? "Resolved in the buyer's favour — refunded"
            : "Resolved in your favour"
        }
      >
        {buyerWon ? "Buyer won" : "Seller won"}
      </span>
    );
  }
  return (
    <span className="rounded border border-red-900/50 bg-red-950/40 px-2 py-0.5 text-[11px] font-medium text-red-400">
      Needs response
    </span>
  );
}

export default async function DisputesPage() {
  const [disputes, payments, offline] = await Promise.all([
    getDisputes(),
    listPayments(),
    isOffline(),
  ]);

  const open = disputes.filter((d) => d.status !== "RESOLVED").length;
  // Orders only: dispute simulation replays an Orders v2 capture lifecycle,
  // and simulateDispute refuses a reporting row server-side anyway.
  const completedOrders = payments
    .filter(isOrder)
    .filter((o) => o.status === "COMPLETED")
    .slice(0, 50)
    .map((o) => ({
      id: o.id,
      label: `${o.id} · ${o.customer} · ${fmtCurrency(o.amount, o.currency)}`,
    }));

  return (
    <div className="flex flex-col gap-8 p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Disputes</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Buyer disputes against captured payments — {open} awaiting a response,{" "}
          {disputes.length - open} resolved.
        </p>
      </div>

      {/* Simulate (offline) / explain (online) */}
      <section className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
        <p className="text-sm font-semibold text-zinc-100">
          Simulate a dispute
        </p>
        <p className="mb-3 mt-0.5 text-xs text-zinc-400">
          {offline
            ? "Opens a dispute against a captured payment and fires CUSTOMER.DISPUTE.CREATED at your handler. Amounts ending .79 dispute themselves automatically on capture."
            : "Dispute simulation is offline-only. Real disputes are opened by buyers and managed in PayPal's Resolution Center."}
        </p>
        {offline ? (
          <SimulateDisputeForm orders={completedOrders} />
        ) : (
          <a
            href="https://www.paypal.com/disputes/"
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-zinc-400 underline underline-offset-2 hover:text-zinc-200"
          >
            Open the PayPal Resolution Center ↗
          </a>
        )}
      </section>

      {/* Table */}
      <div className="rounded-lg border border-zinc-800 bg-zinc-900">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-zinc-800">
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Dispute
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Payment
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Reason
                </th>
                <th className="px-5 py-3.5 text-right font-medium text-zinc-400">
                  Amount
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Stage
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Status
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Updated
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {disputes.length === 0 && (
                <EmptyRow
                  colSpan={8}
                  message="No disputes."
                  hint={
                    offline
                      ? "Capture an amount ending .79, or open one with the form above."
                      : "Disputes are simulated offline — load sample data to explore."
                  }
                />
              )}
              {disputes.map((dispute) => (
                <tr
                  key={dispute.id}
                  id={dispute.id}
                  className="transition-colors hover:bg-zinc-800/40"
                >
                  <td className="px-5 py-4">
                    <span className="font-mono text-xs font-medium text-zinc-300">
                      {dispute.id}
                    </span>
                    <p className="mt-0.5 text-[11px] text-zinc-400">
                      {dispute.customer}
                    </p>
                  </td>
                  <td className="px-5 py-4">
                    <Link
                      href={`/dashboard/payments/${encodeURIComponent(dispute.orderId)}`}
                      className="font-mono text-xs text-zinc-400 transition-colors hover:text-blue-400"
                    >
                      {dispute.transactionId}
                    </Link>
                  </td>
                  <td className="px-5 py-4 text-xs text-zinc-400">
                    {REASON_LABELS[dispute.reason]}
                  </td>
                  <td className="px-5 py-4 text-right font-mono font-medium text-zinc-200">
                    {fmtCurrency(dispute.amount, dispute.currency)}
                  </td>
                  <td className="px-5 py-4">
                    <span className="font-mono text-[11px] text-zinc-400">
                      {dispute.lifeCycleStage}
                    </span>
                  </td>
                  <td className="px-5 py-4">
                    <StatusChip dispute={dispute} />
                  </td>
                  <td className="px-5 py-4 text-xs text-zinc-400">
                    {fmtDateTimeMedium(dispute.updatedAt)}
                  </td>
                  <td className="px-5 py-4">
                    <DisputeActions
                      disputeId={dispute.id}
                      resolved={dispute.status === "RESOLVED"}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="border-t border-zinc-800 px-5 py-3">
          <p className="text-xs text-zinc-400">
            {disputes.length} disputes · accepting a claim (or a buyer-favour
            settlement) refunds the capture and fires PAYMENT.CAPTURE.REFUNDED +
            CUSTOMER.DISPUTE.RESOLVED
          </p>
        </div>
      </div>
    </div>
  );
}
