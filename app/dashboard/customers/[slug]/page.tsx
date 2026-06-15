import { notFound } from 'next/navigation'
import Link from 'next/link'
import { getCustomer } from '@/lib/paypal'
import { fmtCurrency, fmtDate, fmtDateTimeMedium } from '@/lib/format'
import { Badge } from '@/components/ui/badge'
import { StatCard } from '@/components/ui/stat-card'

interface PageProps {
  params: Promise<{ slug: string }>
}

/** Two-letter initials from an email address — "john.doe@…" → "JD". */
function getInitials(email: string): string {
  const name  = email.split('@')[0]
  const parts = name.split(/[._-]/).filter(Boolean)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  return name.slice(0, 2).toUpperCase()
}

/** Latest date across all orders + subscriptions for this customer. */
function getLastActive(customer: Awaited<ReturnType<typeof getCustomer>>): string | null {
  if (!customer) return null
  const dates = [
    ...customer.orders.map((o) => o.createdAt),
    ...customer.subscriptions.map((s) => s.createdAt),
  ]
  return dates.sort().at(-1) ?? null
}

export default async function CustomerDetailPage({ params }: PageProps) {
  const { slug } = await params
  const email    = decodeURIComponent(slug)
  const customer = await getCustomer(email)

  if (!customer) notFound()

  const activeSubscriptions = customer.subscriptions.filter((s) => s.status === 'ACTIVE')
  const completedOrders     = customer.orders.filter((o) => o.status === 'COMPLETED')
  const lastActive          = getLastActive(customer)
  const avgOrder            = completedOrders.length > 0
    ? customer.totalSpend / completedOrders.length
    : 0

  const initials       = getInitials(email)
  const activePlanNames = activeSubscriptions.map((s) => s.planName)

  return (
    <div className="flex flex-col gap-8 p-8">
      {/* Breadcrumb */}
      <div className="flex items-center gap-2 text-xs text-zinc-600">
        <Link href="/dashboard/customers" className="hover:text-zinc-400 transition-colors">
          Customers
        </Link>
        <span>/</span>
        <span className="text-zinc-400 break-all">{email}</span>
      </div>

      {/* Header */}
      <div className="flex items-start gap-5">
        {/* Avatar */}
        <div className="flex h-14 w-14 flex-shrink-0 items-center justify-center rounded-full bg-zinc-700 text-base font-semibold text-zinc-100 select-none">
          {initials}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold text-zinc-50 break-all">{email}</h1>
            {activeSubscriptions.length > 0 && <Badge status="ACTIVE" />}
          </div>

          <p className="mt-1 text-sm text-zinc-500">
            Customer since {fmtDate(customer.firstSeen)}
            {lastActive && lastActive !== customer.firstSeen && (
              <> · Last active {fmtDate(lastActive)}</>
            )}
          </p>

          {/* Quick info row */}
          <div className="mt-3 flex flex-wrap items-center gap-4 text-xs">
            {/* Email as mailto */}
            <a
              href={`mailto:${email}`}
              className="flex items-center gap-1.5 text-zinc-500 hover:text-zinc-300 transition-colors"
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
                <rect x="1" y="3" width="14" height="10" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
                <path d="M1 5l7 5 7-5" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
              </svg>
              {email}
            </a>

            {/* Active plan names */}
            {activePlanNames.length > 0 && (
              <span className="flex items-center gap-1.5 text-zinc-500">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
                  <path d="M8 1L10.09 5.26L14.83 5.99L11.41 9.32L12.18 14.07L8 11.87L3.82 14.07L4.59 9.32L1.17 5.99L5.91 5.26L8 1Z"
                    stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
                </svg>
                {activePlanNames.join(', ')}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <StatCard
          label="Total spend"
          value={fmtCurrency(customer.totalSpend, customer.currency)}
          sub={`${completedOrders.length} completed order${completedOrders.length !== 1 ? 's' : ''}`}
        />
        <StatCard
          label="Avg. order value"
          value={avgOrder > 0 ? fmtCurrency(avgOrder, customer.currency) : '—'}
          sub={`across ${completedOrders.length} completed`}
        />
        <StatCard
          label="Subscriptions"
          value={customer.subscriptions.length.toString()}
          sub={activeSubscriptions.length > 0
            ? `${activeSubscriptions.length} active · ${activePlanNames[0] ?? ''}`
            : 'none active'}
        />
        <StatCard
          label="Last active"
          value={lastActive ? fmtDate(lastActive) : '—'}
          sub={`first seen ${fmtDate(customer.firstSeen)}`}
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
                        <Link
                          href={`/dashboard/orders?id=${order.id}`}
                          className="font-mono text-xs font-medium text-zinc-300 hover:text-blue-400 transition-colors"
                          title={order.id}
                        >
                          {order.id.length > 20
                            ? `${order.id.slice(0, 8)}…${order.id.slice(-6)}`
                            : order.id}
                        </Link>
                      </td>
                      <td className="px-5 py-4">
                        <Badge status={order.status} />
                      </td>
                      <td className="px-5 py-4 text-right font-mono font-medium text-zinc-200">
                        {fmtCurrency(order.amount, order.currency)}
                      </td>
                      <td className="px-5 py-4">
                        <span className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 font-mono text-xs text-zinc-400">
                          {order.intent}
                        </span>
                      </td>
                      <td className="px-5 py-4 text-xs text-zinc-500" title={fmtDateTimeMedium(order.createdAt)}>
                        {fmtDate(order.createdAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex items-center justify-between border-t border-zinc-800 px-5 py-3">
              <p className="text-xs text-zinc-600">{customer.orders.length} orders</p>
              {customer.totalSpend > 0 && (
                <p className="text-xs text-zinc-600">
                  Total: <span className="text-zinc-400">{fmtCurrency(customer.totalSpend, customer.currency)}</span>
                </p>
              )}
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
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Subscription ID</th>
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Plan</th>
                    <th className="px-5 py-3.5 text-right font-medium text-zinc-500">Amount</th>
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Status</th>
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Started</th>
                    <th className="px-5 py-3.5 text-left font-medium text-zinc-500">Next billing</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800">
                  {customer.subscriptions.map((sub) => (
                    <tr key={sub.id} className="transition-colors hover:bg-zinc-800/40">
                      <td className="px-5 py-4">
                        <span className="font-mono text-xs font-medium text-zinc-300" title={sub.id}>
                          {sub.id.length > 20
                            ? `${sub.id.slice(0, 8)}…${sub.id.slice(-6)}`
                            : sub.id}
                        </span>
                      </td>
                      <td className="px-5 py-4">
                        <div>
                          <p className="text-xs font-medium text-zinc-300">{sub.planName}</p>
                          <p className="mt-0.5 font-mono text-[10px] text-zinc-600">{sub.planId}</p>
                        </div>
                      </td>
                      <td className="px-5 py-4 text-right font-mono font-medium text-zinc-200">
                        {fmtCurrency(sub.amount, sub.currency)}
                      </td>
                      <td className="px-5 py-4">
                        <Badge status={sub.status} />
                      </td>
                      <td className="px-5 py-4 text-xs text-zinc-500">
                        {fmtDate(sub.createdAt)}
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
                {customer.subscriptions.length} subscription{customer.subscriptions.length !== 1 ? 's' : ''}
                {activeSubscriptions.length > 0 && ` · ${activeSubscriptions.length} active`}
              </p>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}
