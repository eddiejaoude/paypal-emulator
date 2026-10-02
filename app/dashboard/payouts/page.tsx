import type { Metadata } from "next";
import { getPayoutBatchesPage } from "@/lib/payout-store";
import { isOffline } from "@/lib/env";
import { fmtCurrency, fmtCurrencyList, fmtDateTimeMedium } from "@/lib/format";
import { PayoutBatchActions } from "@/components/dashboard/payout-actions";
import { PayoutBatchStatusChip } from "@/components/dashboard/payout-status-chip";
import { ClickableTr } from "@/components/ui/clickable-tr";
import { RovingRowsProvider } from "@/components/ui/roving-rows";
import { EmptyRow } from "@/components/ui/empty-state";
import { Pagination } from "@/components/ui/pagination";
import { navLabel } from "@/components/layout/nav-items";
import { MoneyCell } from "@/components/ui/money-cell";

export const metadata: Metadata = { title: navLabel("payouts") };

/**
 * Batches per page. The headline figures and the pager's total are SQL
 * counts, so this bounds what is RENDERED without making any figure on the
 * page depend on it.
 */
const PAGE_SIZE = 100;

/**
 * The Payouts page: every emulated Payouts v1 batch, with the time-travel
 * step its status allows, a page at a time. The batch is where the lifecycle
 * lives; the items (and their own outcomes) are on the batch's page.
 */
export default async function PayoutsPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}) {
  const { page: pageParam } = await searchParams;
  const requestedPage = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);

  const [{ batches, total, pending, paidOut, currency, page }, offline] =
    await Promise.all([
      // Clamped to the last page by the read itself, which is the only place
      // the total is known before the rows are.
      getPayoutBatchesPage(requestedPage, PAGE_SIZE),
      isOffline(),
    ]);

  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Payouts</h1>
        <p className="mt-1 text-sm text-zinc-400">
          {total === 0
            ? "Payouts v1, emulated offline: create a batch, then walk it through PROCESSING to SUCCESS."
            : `${pending} of ${total} batches still in flight, ${fmtCurrencyList(paidOut, currency)} actually paid out.`}
        </p>
      </div>

      <div className="rounded-lg border border-zinc-800 bg-zinc-900">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[48rem] text-sm">
            <thead>
              <tr className="border-b border-zinc-800">
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Batch
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Sender batch id
                </th>
                <th className="px-5 py-3.5 text-right font-medium text-zinc-400">
                  Amount
                </th>
                <th className="px-5 py-3.5 text-right font-medium text-zinc-400">
                  Items
                </th>
                <th className="px-5 py-3.5 text-right font-medium text-zinc-400">
                  Fees
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Status
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Created
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {batches.length === 0 && (
                <EmptyRow
                  colSpan={8}
                  message="No payout batches."
                  hint={
                    offline
                      ? "POST /api/mock/v1/payments/payouts to create one, or load sample data in Settings."
                      : "Payouts are emulated offline. Switch to offline mode to explore them."
                  }
                />
              )}
              <RovingRowsProvider count={batches.length}>
                {batches.map((batch, index) => (
                  <ClickableTr
                    key={batch.id}
                    index={index}
                    href={`/dashboard/payouts/${encodeURIComponent(batch.id)}`}
                    label={`Open payout batch ${batch.id}`}
                    className="transition-colors hover:bg-zinc-800/40"
                  >
                    <td className="px-5 py-4 font-mono text-xs font-medium text-zinc-300">
                      {batch.id}
                    </td>
                    <td className="px-5 py-4 font-mono text-[11px] text-zinc-400">
                      {batch.senderBatchId}
                    </td>
                    <MoneyCell>
                      {fmtCurrency(batch.amount, batch.currency)}
                    </MoneyCell>
                    <td className="px-5 py-4 text-right font-mono text-xs text-zinc-400">
                      {batch.items.length}
                    </td>
                    <td className="px-5 py-4 text-right font-mono text-xs text-zinc-400">
                      {fmtCurrency(batch.fees, batch.currency)}
                    </td>
                    <td className="px-5 py-4">
                      <PayoutBatchStatusChip status={batch.status} />
                    </td>
                    <td className="px-5 py-4 text-xs text-zinc-400">
                      {fmtDateTimeMedium(batch.createdAt)}
                    </td>
                    <td className="px-5 py-4">
                      <PayoutBatchActions
                        batchId={batch.id}
                        status={batch.status}
                      />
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
          basePath="/dashboard/payouts"
          label="payout batches"
          hint="completing a batch settles every item and fires each item's event before PAYMENT.PAYOUTSBATCH.SUCCESS"
        />
      </div>
    </div>
  );
}
