import Link from "next/link";
import { listCustomersPage } from "@/lib/paypal";
import { emptySyncedDataHint } from "@/lib/sync-status";
import { fmtCurrencyList, fmtDate } from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { ClickableTr } from "@/components/ui/clickable-tr";
import { EmptyRow } from "@/components/ui/empty-state";
import { RovingRowsProvider } from "@/components/ui/roving-rows";
import { MissingRecordNotice } from "@/components/ui/missing-record-notice";
import { Pagination } from "@/components/ui/pagination";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";
import { MoneyCell } from "@/components/ui/money-cell";

export const metadata: Metadata = { title: navLabel("customers") };

/** Two-letter initials from an email address. */
function getInitials(email: string): string {
  const name = email.split("@")[0] ?? email;
  const parts = name.split(/[._-]/).filter(Boolean);
  // Two parts is what "at least two" meant, and filter(Boolean) leaves
  // only non-empty ones — so both heads are there to read.
  const [first, second] = parts;
  if (first && second) {
    return (first.charAt(0) + second.charAt(0)).toUpperCase();
  }
  return name.slice(0, 2).toUpperCase();
}

const PAGE_SIZE = 50;

export default async function CustomersPage({
  searchParams,
}: {
  searchParams: Promise<{ missing?: string; page?: string }>;
}) {
  // ?missing=<email> — set when a customer detail page redirected here
  // because its records vanished (sync or sample/real mode switch).
  const { missing, page: pageParam } = await searchParams;
  const page = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);

  // Join, pagination, and per-currency spend run in SQL — the page never
  // loads the whole transaction or subscriber tables. The hint answers the
  // question an empty table raises on PayPal's sandbox: customers are derived
  // from synced transactions and stored subscribers (lib/sync-store), so
  // "no customers" is really "nothing has been synced, or the sync returned
  // nothing".
  const [{ customers, total }, emptyHint] = await Promise.all([
    listCustomersPage(page, PAGE_SIZE),
    emptySyncedDataHint("transactions"),
  ]);

  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Customers</h1>
        <p className="mt-1 text-sm text-zinc-400">
          All customers derived from payments and subscriptions.
        </p>
      </div>

      {missing && <MissingRecordNotice id={missing} />}

      {/* Table — always rendered; an EmptyRow fills it when there's no data */}
      <div className="rounded-lg border border-zinc-800 bg-zinc-900">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[42rem] text-sm">
            <thead>
              <tr className="border-b border-zinc-800">
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Customer
                </th>
                <th className="px-5 py-3.5 text-right font-medium text-zinc-400">
                  Payments
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Active plan
                </th>
                <th className="px-5 py-3.5 text-right font-medium text-zinc-400">
                  Total spend
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Last active
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {customers.length === 0 && (
                <EmptyRow
                  colSpan={5}
                  message="No customers yet."
                  hint={
                    emptyHint ?? "Sync your PayPal data to populate this list."
                  }
                />
              )}
              <RovingRowsProvider count={customers.length}>
                {customers.map((customer, i) => {
                  const hasActiveSub = customer.activePlanNames.length > 0;

                  return (
                    <ClickableTr
                      key={customer.email}
                      index={i}
                      href={`/dashboard/customers/${encodeURIComponent(customer.email)}`}
                      label={`Open customer ${customer.email}`}
                      className="transition-colors hover:bg-zinc-800/40"
                    >
                      {/* Customer: avatar + email */}
                      <td className="px-5 py-4">
                        <div className="flex items-center gap-3">
                          <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-zinc-700 text-xs font-semibold text-zinc-200 select-none">
                            {getInitials(customer.email)}
                          </div>
                          <div className="min-w-0">
                            <Link
                              href={`/dashboard/customers/${encodeURIComponent(customer.email)}`}
                              className="block font-medium text-zinc-200 hover:text-blue-400 transition-colors truncate"
                            >
                              {customer.email}
                            </Link>
                            <p className="text-[11px] text-zinc-400 mt-0.5">
                              {customer.completedPaymentCount} completed · since{" "}
                              {fmtDate(customer.firstSeen)}
                            </p>
                          </div>
                          {hasActiveSub && (
                            <div className="flex-shrink-0">
                              <Badge status="ACTIVE" />
                            </div>
                          )}
                        </div>
                      </td>

                      {/* Payments */}
                      <td className="px-5 py-4 text-right">
                        <span className="font-mono text-zinc-300">
                          {customer.paymentCount}
                        </span>
                        {customer.paymentCount > 0 && (
                          <p className="text-[11px] text-zinc-400 mt-0.5 text-right">
                            {customer.completedPaymentCount} done
                          </p>
                        )}
                      </td>

                      {/* Active plan */}
                      <td className="px-5 py-4 max-w-[180px]">
                        {hasActiveSub ? (
                          <span className="text-xs text-zinc-300 line-clamp-2">
                            {customer.activePlanNames.join(", ")}
                          </span>
                        ) : (
                          <span className="text-zinc-400">None</span>
                        )}
                      </td>

                      {/* Total spend — one amount per currency, never summed.
                          "None" rather than a dash: a lone dash in a cell reads
                          as nothing at all to assistive tech (#578). Sans,
                          muted and normal weight like the plan cell's "None",
                          so a scan down the column does not read the word as
                          a figure. */}
                      <MoneyCell>
                        {customer.spend.length > 0 ? (
                          fmtCurrencyList(customer.spend)
                        ) : (
                          <span className="font-sans font-normal text-zinc-400">
                            None
                          </span>
                        )}
                      </MoneyCell>

                      {/* Last active */}
                      <td className="px-5 py-4 text-xs text-zinc-400">
                        {fmtDate(customer.lastActive)}
                      </td>
                    </ClickableTr>
                  );
                })}
              </RovingRowsProvider>
            </tbody>
          </table>
        </div>
        <Pagination
          page={page}
          pageSize={PAGE_SIZE}
          total={total}
          basePath="/dashboard/customers"
          label="customers"
        />
      </div>
    </div>
  );
}
