import Link from "next/link";
import { listCustomers } from "@/lib/paypal";
import { fmtCurrency, fmtDate } from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { ClickableTr } from "@/components/ui/clickable-tr";
import { EmptyRow } from "@/components/ui/empty-state";
import { MissingRecordNotice } from "@/components/ui/missing-record-notice";
import { Pagination } from "@/components/ui/pagination";
import type { Customer } from "@/types";

/** Two-letter initials from an email address. */
function getInitials(email: string): string {
  const name = email.split("@")[0];
  const parts = name.split(/[._-]/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

/** Latest date across all orders + subscriptions. */
function getLastActive(customer: Customer): string {
  const dates = [
    ...customer.orders.map((o) => o.createdAt),
    ...customer.subscriptions.map((s) => s.createdAt),
  ];
  return dates.sort().at(-1) ?? customer.firstSeen;
}

/** Readable subscription summary: plan name(s) or "None". */
function subSummary(customer: Customer): string {
  const active = customer.subscriptions.filter((s) => s.status === "ACTIVE");
  if (active.length === 0) return "—";
  if (active.length === 1) return active[0].planName;
  return active.map((s) => s.planName).join(", ");
}

const PAGE_SIZE = 50;

export default async function CustomersPage({
  searchParams,
}: {
  searchParams: Promise<{ missing?: string; page?: string }>;
}) {
  // ?missing=<email> — set when a customer detail page redirected here
  // because its records vanished (sync or sample/real mode switch).
  const [{ missing, page: pageParam }, allCustomers] = await Promise.all([
    searchParams,
    listCustomers(),
  ]);
  const page = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);
  const total = allCustomers.length;
  // The join happens in memory (cheap); pagination keeps the rendered DOM
  // bounded when thousands of customers are synced.
  const customers = allCustomers.slice(
    (page - 1) * PAGE_SIZE,
    page * PAGE_SIZE,
  );

  return (
    <div className="flex flex-col gap-8 p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Customers</h1>
        <p className="mt-1 text-sm text-zinc-500">
          All customers derived from orders and subscriptions.
        </p>
      </div>

      {missing && <MissingRecordNotice id={missing} />}

      {/* Table — always rendered; an EmptyRow fills it when there's no data */}
      <div className="rounded-lg border border-zinc-800 bg-zinc-900">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-zinc-800">
                <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                  Customer
                </th>
                <th className="px-5 py-3.5 text-right font-medium text-zinc-500">
                  Orders
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                  Active plan
                </th>
                <th className="px-5 py-3.5 text-right font-medium text-zinc-500">
                  Total spend
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                  Last active
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {customers.length === 0 && (
                <EmptyRow
                  colSpan={5}
                  message="No customers yet."
                  hint="Sync your PayPal data to populate this list."
                />
              )}
              {customers.map((customer) => {
                const hasActiveSub = customer.subscriptions.some(
                  (s) => s.status === "ACTIVE",
                );
                const lastActive = getLastActive(customer);
                const planSummary = subSummary(customer);
                const completedCount = customer.orders.filter(
                  (o) => o.status === "COMPLETED",
                ).length;

                return (
                  <ClickableTr
                    key={customer.email}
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
                          <p className="text-[11px] text-zinc-500 mt-0.5">
                            {completedCount} completed · since{" "}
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

                    {/* Orders */}
                    <td className="px-5 py-4 text-right">
                      <span className="font-mono text-zinc-300">
                        {customer.orders.length}
                      </span>
                      {customer.orders.length > 0 && (
                        <p className="text-[11px] text-zinc-500 mt-0.5 text-right">
                          {completedCount} done
                        </p>
                      )}
                    </td>

                    {/* Active plan */}
                    <td className="px-5 py-4 max-w-[180px]">
                      {planSummary === "—" ? (
                        <span className="text-zinc-500">—</span>
                      ) : (
                        <span className="text-xs text-zinc-300 line-clamp-2">
                          {planSummary}
                        </span>
                      )}
                    </td>

                    {/* Total spend */}
                    <td className="px-5 py-4 text-right font-mono font-medium text-zinc-200">
                      {fmtCurrency(customer.totalSpend, customer.currency)}
                    </td>

                    {/* Last active */}
                    <td className="px-5 py-4 text-xs text-zinc-500">
                      {fmtDate(lastActive)}
                    </td>
                  </ClickableTr>
                );
              })}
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
