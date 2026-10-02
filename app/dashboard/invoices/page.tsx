import type { Metadata } from "next";
import { getInvoicesPage } from "@/lib/invoice-store";
import { isOffline } from "@/lib/env";
import {
  fmtBilledTo,
  fmtCurrency,
  fmtCurrencyList,
  fmtDate,
} from "@/lib/format";
import { InvoiceActions } from "@/components/dashboard/invoice-actions";
import { ClickableTr } from "@/components/ui/clickable-tr";
import { RovingRowsProvider } from "@/components/ui/roving-rows";
import { EmptyRow } from "@/components/ui/empty-state";
import { Pagination } from "@/components/ui/pagination";
import { navLabel } from "@/components/layout/nav-items";
import { InvoiceStatusChip } from "@/components/dashboard/invoice-status-chip";
import { MoneyCell } from "@/components/ui/money-cell";

export const metadata: Metadata = { title: navLabel("invoices") };

/**
 * Invoice rows per page. The headline figures and the pager's total are SQL
 * counts, so this bounds what is RENDERED without making any figure on the
 * page depend on it.
 */
const PAGE_SIZE = 100;

/**
 * The Invoices page: every emulated Invoicing v2 invoice, with the action its
 * own status allows on each row, a page at a time.
 *
 * The three headline figures come from a COUNT over the whole table, not from
 * the rows on screen — same rule as Disputes — so "outstanding" stays true
 * however few rows are listed, and whichever page is. Outstanding is one
 * figure per currency, never a sum across them (#596).
 */
export default async function InvoicesPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}) {
  const { page: pageParam } = await searchParams;
  const requestedPage = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);

  const [{ invoices, total, unpaid, outstanding, currency, page }, offline] =
    await Promise.all([
      // Clamped to the last page by the read itself, which is the only place
      // the total is known before the rows are.
      getInvoicesPage(requestedPage, PAGE_SIZE),
      isOffline(),
    ]);

  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Invoices</h1>
        <p className="mt-1 text-sm text-zinc-400">
          {total === 0
            ? "Invoicing v2, emulated offline: create a draft, send it, record what the customer paid."
            : `${unpaid} awaiting payment, ${fmtCurrencyList(outstanding, currency)} outstanding of ${total} invoices.`}
        </p>
      </div>

      <div className="rounded-lg border border-zinc-800 bg-zinc-900">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[48rem] text-sm">
            <thead>
              <tr className="border-b border-zinc-800">
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Invoice
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Billed to
                </th>
                <th className="px-5 py-3.5 text-right font-medium text-zinc-400">
                  Amount
                </th>
                <th className="px-5 py-3.5 text-right font-medium text-zinc-400">
                  Due
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Status
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Due date
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {invoices.length === 0 && (
                <EmptyRow
                  colSpan={7}
                  message="No invoices."
                  hint={
                    offline
                      ? "POST /api/mock/v2/invoicing/invoices to create one, or load sample data in Settings."
                      : "Invoices are emulated offline. Switch to offline mode to explore them."
                  }
                />
              )}
              <RovingRowsProvider count={invoices.length}>
                {invoices.map((invoice, index) => (
                  <ClickableTr
                    key={invoice.id}
                    index={index}
                    href={`/dashboard/invoices/${encodeURIComponent(invoice.id)}`}
                    label={`Open invoice ${invoice.number}`}
                    className="transition-colors hover:bg-zinc-800/40"
                  >
                    <td className="px-5 py-4">
                      <span className="font-mono text-xs font-medium text-zinc-300">
                        {invoice.number}
                      </span>
                      <p className="mt-0.5 font-mono text-[11px] text-zinc-400">
                        {invoice.id}
                      </p>
                    </td>
                    <td className="px-5 py-4 text-xs text-zinc-400">
                      {fmtBilledTo(invoice)}
                    </td>
                    <MoneyCell>
                      {fmtCurrency(invoice.amount, invoice.currency)}
                    </MoneyCell>
                    <td className="px-5 py-4 text-right font-mono text-xs text-zinc-400">
                      {fmtCurrency(
                        Math.max(invoice.amount - invoice.paidAmount, 0),
                        invoice.currency,
                      )}
                    </td>
                    <td className="px-5 py-4">
                      <InvoiceStatusChip status={invoice.status} />
                    </td>
                    <td className="px-5 py-4 text-xs text-zinc-400">
                      {fmtDate(invoice.dueDate)}
                    </td>
                    <td className="px-5 py-4">
                      <InvoiceActions
                        invoiceId={invoice.id}
                        status={invoice.status}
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
          basePath="/dashboard/invoices"
          label="invoices"
          hint="recording a payment fires INVOICING.INVOICE.PAID, for a partial payment too"
        />
      </div>
    </div>
  );
}
