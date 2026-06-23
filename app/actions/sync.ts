'use server'

/**
 * Sync Server Actions — pull live PayPal data into Studio's local SQLite store.
 *
 * Called directly from client components (Next.js 14+ Server Actions).
 * revalidatePath() ensures server components re-render with fresh data after sync.
 *
 * Data flow:
 *   SyncIndicator button → syncAll() → PayPal API → SQLite
 *   lib/paypal.ts functions → check SQLite first → fall back to mock if empty
 */

import { revalidatePath } from 'next/cache'
import { eventBus, REFRESH_UI } from '@/lib/event-bus'
import {
  getPayPalToken,
  fetchPayPalTransactions,
  fetchPayPalPlans,
  fetchPayPalWebhookEndpoints,
  fetchPayPalWebhookEvents,
} from '@/lib/paypal-api'
import {
  replaceTransactions,
  replacePlans,
  replaceWebhookEndpoints,
  setSyncMeta,
  clearAllSyncedData,
  getConfig,
  setConfig,
  addSyncRun,
  type SyncDataType,
} from '@/lib/sync-store'

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SyncResult {
  success: boolean
  error?:  string
  counts?: Partial<Record<SyncDataType, number>>
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function getSyncDays(): Promise<number> {
  const raw = await getConfig('sync_days', '7')
  const n   = parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : 7
}

// ─── Actions ─────────────────────────────────────────────────────────────────

/**
 * Sync all PayPal data types in parallel.
 * On success, all dashboard pages re-render with live data.
 */
export async function syncAll(): Promise<SyncResult> {
  const runId     = `run-${Date.now()}`
  const startedAt = new Date().toISOString()

  try {
    const [token, days] = await Promise.all([
      getPayPalToken(),
      getSyncDays(),
    ])

    const [transactions, plans, endpoints, events] = await Promise.all([
      fetchPayPalTransactions(token, days),
      fetchPayPalPlans(token),
      fetchPayPalWebhookEndpoints(token),
      fetchPayPalWebhookEvents(token),
    ])

    await Promise.all([
      replaceTransactions(transactions).then(() =>
        setSyncMeta('transactions', transactions.length),
      ),
      replacePlans(plans).then(() =>
        setSyncMeta('plans', plans.length),
      ),
      replaceWebhookEndpoints(endpoints).then(() =>
        setSyncMeta('webhook_endpoints', endpoints.length),
      ),
      setSyncMeta('webhook_events', events.length),
    ])

    const counts = {
      transactions:       transactions.length,
      plans:              plans.length,
      webhook_endpoints:  endpoints.length,
      webhook_events:     events.length,
    }

    // Record this sync run in history
    await addSyncRun({
      id:         runId,
      startedAt,
      finishedAt: new Date().toISOString(),
      success:    true,
      error:      null,
      counts,
    })

    // Re-render all dashboard pages so they pick up the synced data
    revalidatePath('/dashboard', 'layout')
    eventBus.emit(REFRESH_UI)

    return { success: true, counts }
  } catch (err) {
    const error = err instanceof Error ? err.message : 'Sync failed'

    // Record the failure
    await addSyncRun({
      id:         runId,
      startedAt,
      finishedAt: new Date().toISOString(),
      success:    false,
      error,
      counts:     {},
    }).catch(() => undefined)

    return { success: false, error }
  }
}

/**
 * Sync a single data type. Useful when only one section needs refreshing.
 */
export async function syncDataType(type: SyncDataType): Promise<SyncResult> {
  try {
    const [token, days] = await Promise.all([
      getPayPalToken(),
      getSyncDays(),
    ])

    switch (type) {
      case 'transactions': {
        const items = await fetchPayPalTransactions(token, days)
        await replaceTransactions(items)
        await setSyncMeta('transactions', items.length)
        revalidatePath('/dashboard/orders')
        revalidatePath('/dashboard')
        eventBus.emit(REFRESH_UI)
        return { success: true, counts: { transactions: items.length } }
      }
      case 'plans': {
        const items = await fetchPayPalPlans(token)
        await replacePlans(items)
        await setSyncMeta('plans', items.length)
        revalidatePath('/dashboard/subscriptions')
        revalidatePath('/dashboard')
        eventBus.emit(REFRESH_UI)
        return { success: true, counts: { plans: items.length } }
      }
      case 'webhook_endpoints': {
        const items = await fetchPayPalWebhookEndpoints(token)
        await replaceWebhookEndpoints(items)
        await setSyncMeta('webhook_endpoints', items.length)
        revalidatePath('/dashboard/webhooks')
        eventBus.emit(REFRESH_UI)
        return { success: true, counts: { webhook_endpoints: items.length } }
      }
      case 'webhook_events': {
        const items = await fetchPayPalWebhookEvents(token)
        await setSyncMeta('webhook_events', items.length)
        eventBus.emit(REFRESH_UI)
        return { success: true, counts: { webhook_events: items.length } }
      }
    }
  } catch (err) {
    return {
      success: false,
      error:   err instanceof Error ? err.message : 'Sync failed',
    }
  }
}

/**
 * Clear all synced data — all dashboard pages return to mock data.
 * Webhook events received via the proxy are NOT cleared.
 */
export async function loadMockData(): Promise<void> {
  await clearAllSyncedData()
  revalidatePath('/dashboard', 'layout')
  eventBus.emit(REFRESH_UI)
}

/**
 * Update the sync window (number of days to fetch on next sync).
 * Stored in SQLite so it persists across restarts without .env changes.
 */
export async function updateSyncDays(days: number): Promise<void> {
  const clamped = Math.max(1, Math.min(365, days))
  await setConfig('sync_days', String(clamped))
  revalidatePath('/dashboard/settings')
}
