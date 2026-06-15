/**
 * PayPal API client
 *
 * Currently returns mock data. Replace each function body with a real
 * fetch call once you're ready to wire up the API.
 *
 * All functions are async so swapping in real API calls requires no
 * changes to the calling components.
 */

import { getApiBase } from '@/lib/env'
import type { Order, BillingPlan, Subscriber, WebhookEvent, WebhookEndpoint, ApiLog, OrderWithTimeline, HealthCheck } from '@/types'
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

// ─── Auth ────────────────────────────────────────────────────────────────────

/** Exchange client credentials for a bearer token. */
export async function getAccessToken(): Promise<string> {
  // TODO: replace with real call
  // const base = getApiBase()
  // const res = await fetch(`${base}/v1/oauth2/token`, {
  //   method: 'POST',
  //   headers: {
  //     Authorization: `Basic ${Buffer.from(`${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`).toString('base64')}`,
  //     'Content-Type': 'application/x-www-form-urlencoded',
  //   },
  //   body: 'grant_type=client_credentials',
  // })
  // const data = await res.json()
  // return data.access_token
  void getApiBase()
  return 'mock-access-token'
}

// ─── Orders ──────────────────────────────────────────────────────────────────

export async function listOrders(): Promise<Order[]> {
  return mockOrders
}

export async function getOrder(id: string): Promise<Order | null> {
  return mockOrders.find((o) => o.id === id) ?? null
}

// ─── Subscriptions ───────────────────────────────────────────────────────────

export async function listPlans(): Promise<BillingPlan[]> {
  return mockPlans
}

export async function listSubscribers(): Promise<Subscriber[]> {
  return mockSubscribers
}

// ─── Webhooks ────────────────────────────────────────────────────────────────

export async function listWebhookEvents(): Promise<WebhookEvent[]> {
  return mockWebhookEvents
}

export async function listWebhookEndpoints(): Promise<WebhookEndpoint[]> {
  return mockWebhookEndpoints
}

// ─── Stats ───────────────────────────────────────────────────────────────────

export async function getDashboardStats() {
  return mockStats
}

// ─── API Logs ─────────────────────────────────────────────────────────────────

export async function listApiLogs(): Promise<ApiLog[]> {
  return mockApiLogs
}

// ─── Order timelines ─────────────────────────────────────────────────────────

export async function listOrdersWithTimeline(): Promise<OrderWithTimeline[]> {
  return mockOrders.map((order) => ({
    ...order,
    timeline: mockOrderTimelines[order.id] ?? [],
  }))
}

// ─── Health checks ───────────────────────────────────────────────────────────

export async function getHealthChecks(): Promise<HealthCheck[]> {
  return mockHealthChecks
}
