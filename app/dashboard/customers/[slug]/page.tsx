import { notFound } from 'next/navigation'
import Link from 'next/link'
import { getCustomer } from '@/lib/paypal'
import { fmtCurrency, fmtDate, fmtDateTimeFull } from '@/lib/format'
import { Badge } from '@/components/ui/badge'
import { StatCard } from '@/components/ui/stat-card'

interface PageProps {
  params: Promise<{ slug: string }>
}

export default async function CustomerDetailPage({ params }: PageProps) {
  const { slug } = await params
  const email = decodeURIComponent(slug)
  const customer = await getCustomer(email)

  if (!customer) notFound()

  const activeSubscriptions = customer.subscriptions.filter((s) => s.status === 'ACTIVE')
  const completedOrders = customer.orders.filter((o) => o.status === 'COMPLETED')

  return (
    <div className="flex flex-col gap-8 p-8">
      {/* Breadcrumb */}
      <div className="flex items-center gap-2 text-xs text-zinc-600">
        <Link href="/dashboard/customers" className="hover:text-zinc-400 transition-colors">
          Customers
        </Link>
        <span>/</span>
        <span className="text-zinc-400">{email}</span>
      </div>

      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50 break-all">{email}</h1>
        <p className="mt-1 text-sm text-zinc-500">
          Customer since {fmtDate(customer.firstSeen)}
        </p>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <StatCard
          label="Total spend"
          value={fmtCurrency(customer.totalSpend, customer.currency)}
          sub={`${completedOrders.length} completed orders`}
        />
        <StatCard
          label="Orders"
          value={customer.orders.length.toString()}
          sub={`${completedOrders.length} completed`}
        />
        <StatCard
          label="Subscriptions"
          value={customer.subscriptions.length.toString()}
          sub={`${activeSubscriptions.length} active`}
        />
        <StatCard
          label="First seen"
          value={fmtDate(customer.firstSeen)}
          sub={fmtDateTimeFull(customer.firstSeen)}
        />
      </div>

      {/* Orders */}
      <section>
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-600">
          Orders
        </h2>
        {customer.orders.length === 0 ? (
          <div className="rounded-lg border border-dashed border-zinc-800 px-5 py-8 text-center">
            <p className="text-sm text-zinc-500">No orders.</p>
          </div>
        ) : (
          <div className="rounded-lg border border-zinc-800 bg-zinc-900">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-zinc-800">
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Order ID</th>
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Status</th>
                    <th className="px-5 py-3.5 text-right font-medium text-zinc-500">Amount</th>
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Intent</th>
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800">
                  {customer.orders.map((order) => (
                    <tr key={order.id} className="transition-colors hover:bg-zinc-800/40">
                      <td className="px-5 py-4">
                        <span className="font-mono text-xs font-medium text-zinc-300">
                          {order.id}
                        </span>
                      </td>
                      <td className="px-5 py-4">
                        <Badge status={order.status} />
                      </td>
                      <td className="px-5 py-4 text-right font-mono font-medium text-zinc-200">
                        {fmtCurrency(order.amount, order.currency)}
                      </td>
                      <td className="px-5 py-4 text-xs text-zinc-500">{order.intent}</td>
                      <td className="px-5 py-4 text-xs text-zinc-500">
                        {fmtDate(order.createdAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="border-t border-zinc-800 px-5 py-3">
              <p className="text-xs text-zinc-600">{customer.orders.length} orders</p>
            </div>
          </div>
        )}
      </section>

      {/* Subscriptions */}
      <section>
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-600">
          Subscriptions
        </h2>
        {customer.subscriptions.length === 0 ? (
          <div className="rounded-lg border border-dashed border-zinc-800 px-5 py-8 text-center">
            <p className="text-sm text-zinc-500">No subscriptions.</p>
          </div>
        ) : (
          <div className="rounded-lg border border-zinc-800 bg-zinc-900">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-zinc-800">
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                      Subscription ID
                    </th>
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Plan</th>
                    <th className="px-5 py-3.5 text-right font-medium text-zinc-500">Amount</th>
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Status</th>
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">
                      Next billing
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800">
                  {customer.subscriptions.map((sub) => (
                    <tr key={sub.id} className="transition-colors hover:bg-zinc-800/40">
                      <td className="px-5 py-4">
                        <span className="font-mono text-xs font-medium text-zinc-300">
                          {sub.id}
                        </span>
                      </td>
                      <td className="px-5 py-4 text-xs text-zinc-500">{sub.planName}</td>
                      <td className="px-5 py-4 text-right font-mono font-medium text-zinc-200">
                        {fmtCurrency(sub.amount, sub.currency)}
                      </td>
                      <td className="px-5 py-4">
                        <Badge status={sub.status} />
                      </td>
                      <td className="px-5 py-4 text-xs text-zinc-500">
                        {sub.nextBillingDate === '—' ? '—' : fmtDate(sub.nextBillingDate)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="border-t border-zinc-800 px-5 py-3">
              <p className="text-xs text-zinc-600">
                {customer.subscriptions.length} subscription
                {customer.subscriptions.length !== 1 ? 's' : ''}
              </p>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}
