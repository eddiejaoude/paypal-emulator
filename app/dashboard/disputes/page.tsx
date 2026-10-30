import Link from "next/link";
import { getDisputesPage, getPendingOfferDisputes } from "@/lib/dispute-store";
import { listCompletedOrderChoices } from "@/lib/paypal";
import { isOffline } from "@/lib/env";
import { disputeStateFor } from "@/lib/emulator/wire";
import { fmtCurrency, fmtDateTimeMedium } from "@/lib/format";
import { DisputeActions } from "@/components/dashboard/dispute-actions";
import { SimulateDisputeForm } from "@/components/dashboard/simulate-dispute";
import { ClickableTr } from "@/components/ui/clickable-tr";
import { RovingRowsProvider } from "@/components/ui/roving-rows";
import { RowActionCell } from "@/components/ui/row-action-cell";
import { EmptyRow } from "@/components/ui/empty-state";
import { Pagination } from "@/components/ui/pagination";
import { Explanation } from "@/components/ui/explanation";
import type { Dispute } from "@/types";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";
import { MoneyCell } from "@/components/ui/money-cell";
import { CARD } from "@/components/ui/card";

export const metadata: Metadata = { title: navLabel("disputes") };

const REASON_LABELS: Record<Dispute["reason"], string> = {
  MERCHANDISE_OR_SERVICE_NOT_RECEIVED: "Item not received",
  MERCHANDISE_OR_SERVICE_NOT_AS_DESCRIBED: "Not as described",
  UNAUTHORISED: "Unauthorized",
  CREDIT_NOT_PROCESSED: "Credit not processed",
  DUPLICATE_TRANSACTION: "Duplicate transaction",
  INCORRECT_AMOUNT: "Incorrect amount",
  OTHER: "Other",
};

function StatusChip({ dispute }: { dispute: Dispute }) {
  if (dispute.status === "RESOLVED") {
    const buyerWon = dispute.outcome === "RESOLVED_BUYER_FAVOUR";
    return (
      <Explanation
        className={`border px-2 py-0.5 text-[11px] font-medium ${
          buyerWon
            ? "border-amber-900/50 bg-amber-950/40 text-amber-400"
            : "border-green-900/50 bg-green-950/40 text-green-400"
        }`}
        explanation={
          buyerWon
            ? "Resolved in the buyer's favor. The payment was refunded."
            : "Resolved in your favor"
        }
      >
        {buyerWon ? "Buyer won" : "Seller won"}
      </Explanation>
    );
  }
  // An open dispute now says WHOSE move it is — the dispute_state PayPal
  // derives from the status, which is the field a merchant acts on.
  const waitingOnBuyer = dispute.status === "WAITING_FOR_BUYER_RESPONSE";
  const underReview = dispute.status === "UNDER_REVIEW";
  return (
    <Explanation
      className={`border px-2 py-0.5 text-[11px] font-medium ${
        waitingOnBuyer
          ? "border-blue-900/50 bg-blue-950/40 text-blue-400"
          : underReview
            ? "border-zinc-700 bg-zinc-800/60 text-zinc-300"
            : "border-red-900/50 bg-red-950/40 text-red-400"
      }`}
      explanation={`Dispute state: ${disputeStateFor(dispute.status)}`}
    >
      {waitingOnBuyer
        ? "Buyer's turn"
        : underReview
          ? "PayPal reviewing"
          : "Needs response"}
    </Explanation>
  );
}

/**
 * The lifecycle stage, which is what decides the responses on offer: an
 * INQUIRY can be messaged, offered on and escalated; a CHARGEBACK is
 * PayPal's to decide.
 */
function StageChip({ stage }: { stage: Dispute["lifeCycleStage"] }) {
  const claim = stage === "CHARGEBACK";
  return (
    <Explanation
      className={`border px-2 py-0.5 font-mono text-[11px] ${
        claim
          ? "border-amber-900/50 bg-amber-950/40 text-amber-400"
          : "border-zinc-700 bg-zinc-800/60 text-zinc-300"
      }`}
      explanation={
        claim
          ? "Escalated to a PayPal claim. Only evidence or concession can resolve it."
          : "An inquiry between you and the buyer"
      }
    >
      {stage}
    </Explanation>
  );
}

/**
 * Dispute rows per page. The headline figures and the pager's total are SQL
 * counts, so this bounds what is RENDERED without making any figure on the
 * page depend on it.
 */
const PAGE_SIZE = 100;
/** Orders offered in the simulate picker — a dropdown, not a list. */
const ORDER_CHOICES = 50;

export default async function DisputesPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}) {
  const { page: pageParam } = await searchParams;
  const requestedPage = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);

  // Every read is bounded, and the two figures in the header come from a
  // COUNT rather than from the rows: nothing loads a whole table here.
  // The picker asks for ORDERS only — dispute simulation replays an Orders v2
  // capture lifecycle, and simulateDispute refuses a reporting row anyway.
  const [
    { disputes, total, open, page },
    orderChoices,
    offline,
    pendingOffers,
  ] = await Promise.all([
    // Clamped to the last page by the read itself, which is the only place
    // the total is known before the rows are.
    getDisputesPage(requestedPage, PAGE_SIZE),
    listCompletedOrderChoices(ORDER_CHOICES),
    isOffline(),
    getPendingOfferDisputes(),
  ]);

  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Disputes</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Buyer disputes against captured payments: {open} awaiting a response,{" "}
          {total - open} resolved.
        </p>
      </div>

      {/* Simulate (offline) / explain (online) */}
      <section className={CARD}>
        <p className="text-sm font-semibold text-zinc-100">
          Simulate a dispute
        </p>
        <p className="mb-3 mt-0.5 text-xs text-zinc-400">
          {offline
            ? "Opens a dispute against a captured payment and fires CUSTOMER.DISPUTE.CREATED at your handler. Amounts ending .79 dispute themselves automatically on capture."
            : "Dispute simulation is offline-only. Real disputes are opened by buyers and managed in PayPal's Resolution Center."}
        </p>
        {offline ? (
          <SimulateDisputeForm orders={orderChoices} />
        ) : (
          <a
            href="https://www.paypal.com/disputes/"
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-zinc-400 underline underline-offset-2 hover:text-zinc-200"
          >
            Open the PayPal Resolution Center <span aria-hidden="true">↗</span>
            <span className="sr-only">(opens in a new tab)</span>
          </a>
        )}
      </section>

      {/* Table */}
      <div className="rounded-lg border border-zinc-800 bg-zinc-900">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[44rem] text-sm">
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
                      : "Disputes are simulated offline. Load sample data to explore."
                  }
                />
              )}
              {/* A row opens the disputed payment until a dispute has a
                  page of its own (#1218); its action buttons stay its own
                  (components/ui/roving-rows.tsx). */}
              <RovingRowsProvider count={disputes.length}>
                {disputes.map((dispute, index) => (
                  <ClickableTr
                    key={dispute.id}
                    id={dispute.id}
                    index={index}
                    href={`/dashboard/payments/${encodeURIComponent(dispute.orderId)}`}
                    label={`Open the payment disputed in ${dispute.id}`}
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
                    <MoneyCell>
                      {fmtCurrency(dispute.amount, dispute.currency)}
                    </MoneyCell>
                    <td className="px-5 py-4">
                      <StageChip stage={dispute.lifeCycleStage} />
                    </td>
                    <td className="px-5 py-4">
                      <StatusChip dispute={dispute} />
                    </td>
                    <td className="px-5 py-4 text-xs text-zinc-400">
                      {fmtDateTimeMedium(dispute.updatedAt)}
                    </td>
                    <td className="px-5 py-4">
                      {/* The whole cell is the cell's (#346): a confirm
                          question and the text around the Offer and Evidence
                          inputs are not controls, so without this a click on
                          them opened the payment and dropped the form.
                          `contents` keeps DisputeActions' own layout. */}
                      <RowActionCell className="contents">
                        <DisputeActions
                          disputeId={dispute.id}
                          resolved={dispute.status === "RESOLVED"}
                          stage={dispute.lifeCycleStage}
                          awaitingSeller={
                            dispute.status === "WAITING_FOR_SELLER_RESPONSE"
                          }
                          offerPending={pendingOffers[dispute.id] === true}
                          amount={dispute.amount}
                        />
                      </RowActionCell>
                    </td>
                  </ClickableTr>
                ))}
              </RovingRowsProvider>
            </tbody>
          </table>
        </div>
        <Pagination
          page={page}
          pageSize={PAGE_SIZE}
          total={total}
          basePath="/dashboard/disputes"
          label="disputes"
        />
        {/* Its own row rather than the pager's `hint`: beside Prev and Next
            this sentence squeezes "Page 2 of 2" onto two lines (#627). */}
        <p className="border-t border-zinc-800 px-5 py-3 text-xs text-zinc-400">
          Accepting a claim (or a buyer-favor settlement) refunds the capture
          and fires PAYMENT.CAPTURE.REFUNDED + CUSTOMER.DISPUTE.RESOLVED.
        </p>
      </div>
    </div>
  );
}
