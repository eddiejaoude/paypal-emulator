import Link from 'next/link'
import { listCustomers } from '@/lib/paypal'
import { fmtCurrency, fmtDate } from '@/lib/format'
import { Badge } from '@/components/ui/badge'

export default async function CustomersPage() {
  const customers = await listCustomers()

  return (
    <div className="flex flex-col gap-8 p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Customers</h1>
        <p className="mt-1 text-sm text-zinc-500">
          All customers derived from orders and subscriptions.
        </p>
      </div>

      {/* Table */}
      {customers.length === 0 ? (
        <div className="rounded-lg border border-dashed border-zinc-800 px-5 py-12 text-center">
          <p className="text-sm text-zinc-500">No customers yet.</p>
          <p className="mt-1 text-xs text-zinc-600">
            Sync your PayPal data to populate this list.
          </p>
        </div>
      ) : (
        <div className="rounded-lg border border-zinc-800 bg-zinc-900">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-zinc-800">
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Email</th>
                  <th className="px-5 py-3.5 text-right font-medium text-zinc-500">Orders</th>
                  <th className="px-5 py-3.5 text-right font-medium text-zinc-500">Subscriptions</th>
                  <th className="px-5 py-3.5 text-right font-medium text-zinc-500">Total spend</th>
                  <th className="px-5 py-3.5 text-left font-medium text-zinc-500">First seen</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800">
                {customers.map((customer) => {
                  const hasActiveSub = customer.subscriptions.some(
                    (s) => s.status === 'ACTIVE',
                  )
                  return (
                    <tr
                      key={customer.email}
                      className="transition-colors hover:bg-zinc-800/40"
                    >
                      <td className="px-5 py-4">
                        <div className="flex items-center gap-2">
                          <Link
                            href={`/dashboard/customers/${encodeURIComponent(customer.email)}`}
                            className="font-medium text-zinc-200 hover:text-blue-400 transition-colors"
                          >
                            {customer.email}
                          </Link>
                          {hasActiveSub && <Badge status="ACTIVE" />}
                        </div>
                      </td>
                      <td className="px-5 py-4 text-right font-mono text-zinc-400">
                        {customer.orders.length}
                      </td>
                      <td className="px-5 py-4 text-right font-mono text-zinc-400">
                        {customer.subscriptions.length}
                      </td>
                      <td className="px-5 py-4 text-right font-mono font-medium text-zinc-200">
                        {fmtCurrency(customer.totalSpend, customer.currency)}
                      </td>
                      <td className="px-5 py-4 text-xs text-zinc-500">
                        {fmtDate(customer.firstSeen)}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <div className="border-t border-zinc-800 px-5 py-3">
            <p className="text-xs text-zinc-600">{customers.length} customers</p>
          </div>
        </div>
      )}
    </div>
  )
}
