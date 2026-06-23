import Link from 'next/link'
import { Sidebar, type ActivityItem } from '@/components/layout/sidebar'
import { Header } from '@/components/layout/header'
import { getEnvironment, hasCredentials, getClientId, hasSecret, hasForwardUrl } from '@/lib/env'
import { getAllSyncMeta } from '@/lib/sync-store'
import { listOrders, listWebhookEvents, listSubscribers } from '@/lib/paypal'

// ─── Mock data alert ──────────────────────────────────────────────────────────

type MockState = 'no-credentials' | 'never-synced' | 'synced'

/**
 * Thin alert strip shown on every dashboard page while the developer is
 * looking at sample/mock data.
 *
 * States:
 *   no-credentials — prompt to add Client ID + Secret in Settings
 *   never-synced   — credentials set, prompt to click Sync in the header
 *   synced         — real data loaded, nothing shown
 */
function MockDataAlert({ state }: { state: MockState }) {
  if (state === 'synced') return null

  if (state === 'no-credentials') {
    return (
      <div className="flex items-center gap-3 border-b border-amber-900/30 bg-amber-950/20 px-5 py-2.5">
        {/* Warning icon */}
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden className="flex-shrink-0 text-amber-400">
          <path d="M8 2L14.5 13H1.5L8 2Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          <path d="M8 6v3M8 11v.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
        <p className="text-xs text-amber-300/90">
          <span className="font-semibold">Viewing mock data.</span>{' '}
          Add your{' '}
          <Link
            href="/dashboard/settings"
            className="underline underline-offset-2 transition-colors hover:text-amber-200"
          >
            PayPal Client ID and Secret
          </Link>{' '}
          to connect to the real API, then click{' '}
          <span className="font-mono">Sync</span> in the header to load your live data.
        </p>
      </div>
    )
  }

  // state === 'never-synced'
  return (
    <div className="flex items-center gap-3 border-b border-blue-900/30 bg-blue-950/20 px-5 py-2.5">
      {/* Sync icon */}
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden className="flex-shrink-0 text-blue-400">
        <path d="M14 8A6 6 0 1 1 8 2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        <path d="M8 2l2.5 2.5L8 7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <p className="text-xs text-blue-300/90">
        <span className="font-semibold">Viewing mock data.</span>{' '}
        Your credentials are set — click{' '}
        <span className="font-mono text-blue-300">Sync</span>{' '}
        in the top-right to pull your live PayPal transactions, plans, and webhooks.
      </p>
    </div>
  )
}

// ─── Layout ───────────────────────────────────────────────────────────────────

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const environment   = getEnvironment()
  const credentialsOk = hasCredentials()

  // Mirror the four CredentialRow items shown on the Settings page
  const credSet   = [!!getClientId(), hasSecret(), true /* PAYPAL_ENVIRONMENT always set */, hasForwardUrl()].filter(Boolean).length
  const credTotal = 4

  // Only hit the DB if credentials are present — avoids errors on first boot
  const syncMeta      = credentialsOk
    ? await getAllSyncMeta().catch(() => [])
    : []
  const neverSynced   = syncMeta.every((m) => !m.lastSynced)

  const mockState: MockState = !credentialsOk
    ? 'no-credentials'
    : neverSynced
      ? 'never-synced'
      : 'synced'

  // Build activity feed from real data (falls back to mock before first sync)
  const [orders, webhookEvents, subscribers] = await Promise.all([
    listOrders().catch(() => []),
    listWebhookEvents().catch(() => []),
    listSubscribers().catch(() => []),
  ])

  const activityItems: ActivityItem[] = [
    ...orders.map((o): ActivityItem => ({
      id:        `order-${o.id}`,
      label:     o.id,
      sub:       `${o.customer.split('@')[0]} · $${o.amount}`,
      href:      '/dashboard/orders',
      timestamp: o.createdAt,
      dot:       o.status === 'COMPLETED' ? 'bg-green-400'
               : o.status === 'DECLINED'  ? 'bg-red-400'
               : o.status === 'REFUNDED'  ? 'bg-amber-400'
               : o.status === 'VOIDED'    ? 'bg-zinc-500'
               : 'bg-amber-400',
    })),
    ...webhookEvents.map((e): ActivityItem => ({
      id:        `webhook-${e.id}`,
      label:     e.type.split('.').slice(1).join('.').toLowerCase(),
      sub:       e.resourceId,
      href:      '/dashboard/webhooks',
      timestamp: e.timestamp,
      dot:       e.status === 'DELIVERED' ? 'bg-blue-400'
               : e.status === 'FAILED'    ? 'bg-red-400'
               : 'bg-amber-400',
    })),
    ...subscribers.map((s): ActivityItem => ({
      id:        `sub-${s.id}`,
      label:     s.email.split('@')[0],
      sub:       s.planName,
      href:      '/dashboard/subscriptions',
      timestamp: s.createdAt,
      dot:       s.status === 'ACTIVE'    ? 'bg-green-400'
               : s.status === 'SUSPENDED' ? 'bg-amber-400'
               : s.status === 'CANCELLED' ? 'bg-zinc-500'
               : 'bg-amber-400',
    })),
  ]
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
    .slice(0, 6)

  return (
    <div className="flex h-full">
      <Sidebar environment={environment} activityItems={activityItems} credSet={credSet} credTotal={credTotal} />
      <div className="flex flex-1 flex-col overflow-hidden">
        <Header />
        <MockDataAlert state={mockState} />
        <main className="flex flex-1 flex-col overflow-auto">
          {children}
        </main>
      </div>
    </div>
  )
}
