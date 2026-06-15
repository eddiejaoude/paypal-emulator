'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { mockOrders, mockWebhookEvents, mockSubscribers } from '@/lib/mock'

// ─── Icons ───────────────────────────────────────────────────────────────────

function IconOverview() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect x="1" y="1" width="6" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
      <rect x="9" y="1" width="6" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
      <rect x="1" y="9" width="6" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
      <rect x="9" y="9" width="6" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  )
}

function IconOrders() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect x="1" y="4" width="14" height="10" rx="2" stroke="currentColor" strokeWidth="1.5" />
      <path d="M5 4V3a3 3 0 0 1 6 0v1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M5 9h6M5 11.5h3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

function IconSubscriptions() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d="M14 8A6 6 0 1 1 8 2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M8 2l2.5 2.5L8 7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M8 8v.01" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

function IconWebhooks() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d="M8 1v4M8 11v4M1 8h4M11 8h4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="8" cy="8" r="2.5" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  )
}

function IconLogs() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect x="1" y="2" width="14" height="12" rx="2" stroke="currentColor" strokeWidth="1.5" />
      <path d="M4 6h8M4 8.5h5M4 11h6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

function IconHealth() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d="M8 14s-6-3.5-6-8a6 6 0 0 1 12 0c0 4.5-6 8-6 8Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M5.5 8h1.5l1-2 1.5 4 1-2H12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function IconSandbox() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path d="M6 1h4v5.5l2.5 7.5H3.5L6 6.5V1Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M4.5 10.5h7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

function IconSettings() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="8" cy="8" r="2.5" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M8 1v1.5M8 13.5V15M1 8h1.5M13.5 8H15M3.05 3.05l1.06 1.06M11.89 11.89l1.06 1.06M3.05 12.95l1.06-1.06M11.89 4.11l1.06-1.06"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  )
}

// ─── Nav config ──────────────────────────────────────────────────────────────

const navItems = [
  { href: '/dashboard',               label: 'Overview',      icon: <IconOverview /> },
  { href: '/dashboard/orders',        label: 'Orders',        icon: <IconOrders /> },
  { href: '/dashboard/subscriptions', label: 'Subscriptions', icon: <IconSubscriptions /> },
  { href: '/dashboard/webhooks',      label: 'Webhooks',      icon: <IconWebhooks /> },
  { href: '/dashboard/logs',          label: 'API Logs',      icon: <IconLogs /> },
  { href: '/dashboard/health',        label: 'Health',        icon: <IconHealth /> },
  { href: '/dashboard/sandbox',       label: 'Sandbox',       icon: <IconSandbox /> },
]

// ─── Activity feed ────────────────────────────────────────────────────────────

type ActivityItem = {
  id: string
  label: string
  sub: string
  href: string
  timestamp: string
  dot: string   // tailwind bg colour class
}

function buildActivity(): ActivityItem[] {
  const items: ActivityItem[] = []

  for (const o of mockOrders) {
    const dotColor =
      o.status === 'COMPLETED' ? 'bg-green-400' :
      o.status === 'DECLINED'  ? 'bg-red-400'   :
      o.status === 'REFUNDED'  ? 'bg-amber-400'  :
      o.status === 'VOIDED'    ? 'bg-zinc-500'   :
      'bg-amber-400'

    items.push({
      id: `order-${o.id}`,
      label: o.id,
      sub: `${o.customer.split('@')[0]} · $${o.amount}`,
      href: '/dashboard/orders',
      timestamp: o.createdAt,
      dot: dotColor,
    })
  }

  for (const e of mockWebhookEvents) {
    const dotColor =
      e.status === 'DELIVERED' ? 'bg-blue-400'  :
      e.status === 'FAILED'    ? 'bg-red-400'   :
      'bg-amber-400'

    // Shorten the event type for display: PAYMENT.CAPTURE.COMPLETED → capture.completed
    const shortType = e.type.split('.').slice(1).join('.').toLowerCase()

    items.push({
      id: `webhook-${e.id}`,
      label: shortType,
      sub: e.resourceId,
      href: '/dashboard/webhooks',
      timestamp: e.timestamp,
      dot: dotColor,
    })
  }

  for (const s of mockSubscribers) {
    const dotColor =
      s.status === 'ACTIVE'    ? 'bg-green-400' :
      s.status === 'SUSPENDED' ? 'bg-amber-400' :
      s.status === 'CANCELLED' ? 'bg-zinc-500'  :
      'bg-amber-400'

    items.push({
      id: `sub-${s.id}`,
      label: s.email.split('@')[0],
      sub: s.planName,
      href: '/dashboard/subscriptions',
      timestamp: s.createdAt,
      dot: dotColor,
    })
  }

  // Sort newest first, take top 6
  return items
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
    .slice(0, 6)
}

const ACTIVITY = buildActivity()

function timeAgo(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime()
  const diffMins = Math.floor(diffMs / 60000)
  if (diffMins < 60) return `${diffMins}m ago`
  const diffHrs = Math.floor(diffMins / 60)
  if (diffHrs < 24) return `${diffHrs}h ago`
  return `${Math.floor(diffHrs / 24)}d ago`
}

function ActivityFeed() {
  return (
    <div className="border-t border-zinc-800 px-2 py-3">
      <p className="mb-1.5 px-2 text-xs font-semibold uppercase tracking-widest text-zinc-700">
        Activity
      </p>
      <ul className="space-y-0.5">
        {ACTIVITY.map((item) => (
          <li key={item.id}>
            <Link
              href={item.href}
              className="group flex items-center gap-2.5 rounded-md px-2 py-1.5 transition-colors hover:bg-zinc-900"
            >
              {/* Status dot */}
              <span className={`h-1.5 w-1.5 flex-shrink-0 rounded-full ${item.dot}`} />

              {/* Text */}
              <div className="min-w-0 flex-1">
                <p className="truncate font-mono text-xs text-zinc-300 group-hover:text-zinc-100">
                  {item.label}
                </p>
                <p className="truncate text-xs text-zinc-600">{item.sub}</p>
              </div>

              {/* Time */}
              <span className="flex-shrink-0 text-xs text-zinc-700 group-hover:text-zinc-500">
                {timeAgo(item.timestamp)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  )
}

// ─── Component ───────────────────────────────────────────────────────────────

interface SidebarProps {
  environment?: 'sandbox' | 'live'
}

export function Sidebar({ environment = 'sandbox' }: SidebarProps) {
  const pathname = usePathname()

  return (
    <aside className="flex h-full w-56 flex-col border-r border-zinc-800 bg-zinc-950">
      {/* Logo */}
      <div className="flex h-14 items-center gap-2.5 border-b border-zinc-800 px-4">
        <div className="flex h-6 w-6 items-center justify-center rounded bg-zinc-800 border border-zinc-700">
          {/* >_ terminal prompt — neutral dev tool mark, no trademark conflicts */}
          <svg width="14" height="10" viewBox="0 0 14 10" fill="none" aria-label="PayPal Studio">
            <path d="M1 2l3.5 3L1 8" stroke="#e4e4e7" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M7 8h6" stroke="#e4e4e7" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </div>
        <span className="text-sm font-semibold tracking-tight text-zinc-50">
          PayPal Studio
        </span>
      </div>

      {/* Navigation */}
      <nav className="px-2 py-3">
        <ul className="space-y-0.5">
          {navItems.map(({ href, label, icon }) => {
            const isActive =
              href === '/dashboard'
                ? pathname === '/dashboard'
                : pathname.startsWith(href)

            return (
              <li key={href}>
                <Link
                  href={href}
                  className={`flex items-center gap-2.5 rounded-md px-3 py-2 text-sm transition-colors ${
                    isActive
                      ? 'bg-zinc-800 text-zinc-50'
                      : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'
                  }`}
                >
                  <span className={isActive ? 'text-zinc-50' : 'text-zinc-500'}>
                    {icon}
                  </span>
                  {label}
                </Link>
              </li>
            )
          })}
        </ul>
      </nav>

      {/* Activity feed */}
      <div className="flex-1 overflow-y-auto">
        <ActivityFeed />
      </div>

      {/* Footer */}
      <div className="border-t border-zinc-800 px-3 py-3 space-y-2">
        {/* Environment badge */}
        <div className="flex items-center justify-between rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2">
          <span className="text-xs text-zinc-500">Environment</span>
          <span
            className={`flex items-center gap-1.5 font-mono text-xs font-medium ${
              environment === 'live' ? 'text-green-400' : 'text-amber-400'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                environment === 'live' ? 'bg-green-400' : 'bg-amber-400'
              }`}
            />
            {environment === 'live' ? 'Live' : 'Sandbox'}
          </span>
        </div>

        {/* Settings link */}
        <Link
          href="/dashboard/settings"
          className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-zinc-500 transition-colors hover:text-zinc-300"
        >
          <IconSettings />
          Settings
        </Link>
      </div>
    </aside>
  )
}
