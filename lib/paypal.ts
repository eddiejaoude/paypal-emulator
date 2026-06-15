/**
 * PayPal data layer — checks SQLite sync store first, falls back to mock data.
 *
 * This is the only file dashboard pages call. The sync vs. mock decision
 * is transparent to components — they always call the same functions here.
 *
 * Data flow:
 *   1. Developer opens Studio for the first time → mock data (no SQLite rows)
 *   2. Developer enters credentials + clicks Sync → syncAll() fills SQLite
 *   3. These functions detect filled tables → return real data
 *   4. Developer clicks "Load mock data" in Settings → tables cleared → mock again
 *
 * Real PayPal API calls live in lib/paypal-api.ts (used by sync Server Actions).
 * lib/sync-store.ts handles all SQLite read/write for synced data.
 */

import type {
  Order,
  BillingPlan,
  Subscriber,
  WebhookEvent,
  WebhookEndpoint,
  ApiLog,
  OrderWithTimeline,
  HealthCheck,
  DashboardStats,
} from '@/types'
import {
  mockOrders,
  mockPlans,
  mockSubscribers,
  mockWebhookEvents,
  mockWebhookEndpoints,
  mockStats,
  mockApiLogs,
  mockOrderTimelines,
  mockHealthChecks,
} from '@/lib/mock'
import {
  hasSyncedTransactions,
  getSyncedTransactions,
  hasSyncedPlans,
  getSyncedPlans,
  hasSyncedWebhookEndpoints,
  getSyncedWebhookEndpoints,
} from '@/lib/sync-store'

// ─── Orders ──────────────────────────────────────────────────────────────────

export async function listOrders(): Promise<Order[]> {
  if (await hasSyncedTransactions().catch(() => false)) {
    return getSyncedTransactions()
  }
  return mockOrders
}

export async function getOrder(id: string): Promise<Order | null> {
  const orders = await listOrders()
  return orders.find((o) => o.id === id) ?? null
}

// ─── Subscriptions ───────────────────────────────────────────────────────────

export async function listPlans(): Promise<BillingPlan[]> {
  if (await hasSyncedPlans().catch(() => false)) {
    return getSyncedPlans()
  }
  return mockPlans
}

/**
 * Subscribers — PayPal has no "list all subscribers" endpoint.
 * Synced plans return subscriber counts but not individual subscriber records.
 * This stays as mock until subscription webhooks (BILLING.SUBSCRIPTION.*)
 * populate a future subscribers table via the proxy.
 */
export async function listSubscribers(): Promise<Subscriber[]> {
  return mockSubscribers
}

// ─── Webhooks ────────────────────────────────────────────────────────────────

/** Returns mock webhook events — live events come in via the webhook proxy. */
export async function listWebhookEvents(): Promise<WebhookEvent[]> {
  return mockWebhookEvents
}

export async function listWebhookEndpoints(): Promise<WebhookEndpoint[]> {
  if (await hasSyncedWebhookEndpoints().catch(() => false)) {
    return getSyncedWebhookEndpoints()
  }
  return mockWebhookEndpoints
}

// ─── Stats ───────────────────────────────────────────────────────────────────

/**
 * Compute dashboard stats from live synced data where available,
 * falling back to mock stats for any unsupported dimension.
 */
export async function getDashboardStats(): Promise<DashboardStats> {
  const hasTx = await hasSyncedTransactions().catch(() => false)
  if (!hasTx) return mockStats

  const orders = await getSyncedTransactions()
  const totalRevenue      = orders.reduce((s, o) => s + (o.status === 'COMPLETED' ? o.amount : 0), 0)
  const successfulOrders  = orders.filter((o) => o.status === 'COMPLETED').length
  const currency          = orders[0]?.currency ?? 'USD'

  return {
    ...mockStats,
    totalRevenue,
    successfulOrders,
    currency,
  }
}

// ─── API Logs ─────────────────────────────────────────────────────────────────

export async function listApiLogs(): Promise<ApiLog[]> {
  return mockApiLogs
}

// ─── Order timelines ─────────────────────────────────────────────────────────

export async function listOrdersWithTimeline(): Promise<OrderWithTimeline[]> {
  const orders = await listOrders()
  return orders.map((order) => ({
    ...order,
    timeline: mockOrderTimelines[order.id] ?? [],
  }))
}

// ─── Health checks ───────────────────────────────────────────────────────────

export async function getHealthChecks(): Promise<HealthCheck[]> {
  return mockHealthChecks
}
