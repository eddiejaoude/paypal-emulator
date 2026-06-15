/**
 * PayPal REST API client — real HTTP calls used by sync Server Actions.
 *
 * All functions accept a pre-fetched access token so token exchange
 * only happens once per syncAll() call.
 *
 * API references:
 *   Transaction Search:  /v1/reporting/transactions
 *   Billing Plans:       /v1/billing/plans
 *   Webhook Endpoints:   /v1/notifications/webhooks
 *   Webhook Events:      /v1/notifications/webhooks-events
 */

import { getApiBase } from '@/lib/env'
import type { Order, BillingPlan, WebhookEndpoint, WebhookEvent } from '@/types'

// ─── Auth ────────────────────────────────────────────────────────────────────

/**
 * Exchange client credentials for a bearer token.
 * Throws if credentials are missing or the request fails.
 */
export async function getPayPalToken(): Promise<string> {
  const clientId = process.env.PAYPAL_CLIENT_ID
  const secret   = process.env.PAYPAL_CLIENT_SECRET
  if (!clientId || !secret) {
    throw new Error('PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET are required to sync')
  }

  const creds = Buffer.from(`${clientId}:${secret}`).toString('base64')
  const res = await fetch(`${getApiBase()}/v1/oauth2/token`, {
    method:  'POST',
    headers: {
      Authorization:  `Basic ${creds}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body:  'grant_type=client_credentials',
    cache: 'no-store',
  })

  if (!res.ok) {
    const text = await res.text()
    throw new Error(`PayPal auth failed (${res.status}): ${text}`)
  }

  const data = await res.json() as { access_token: string }
  return data.access_token
}

// ─── Transaction Search ───────────────────────────────────────────────────────

interface PayPalTransactionDetail {
  transaction_info: {
    transaction_id:              string
    transaction_status:          string
    transaction_amount:          { value: string; currency_code: string }
    transaction_initiation_date: string
  }
  payer_info?: {
    email_address?: string
    payer_name?:    { given_name?: string; surname?: string }
  }
}

function mapTransactionStatus(code: string): Order['status'] {
  // S = Success, P = Pending, V = Voided, F = Failed, T = Refunded
  const map: Record<string, Order['status']> = {
    S: 'COMPLETED',
    P: 'PENDING',
    V: 'VOIDED',
    F: 'DECLINED',
    T: 'REFUNDED',
  }
  return map[code] ?? 'PENDING'
}

/**
 * Fetch transactions from the PayPal Transaction Search API.
 * Uses /v1/reporting/transactions (Orders v2 has no list-all endpoint).
 */
export async function fetchPayPalTransactions(
  token: string,
  days: number,
): Promise<Order[]> {
  const end   = new Date()
  const start = new Date(Date.now() - days * 24 * 60 * 60 * 1000)

  // PayPal requires the timezone offset suffix, not Z
  const fmt = (d: Date) =>
    d.toISOString().replace(/\.\d{3}Z$/, '-0000')

  const params = new URLSearchParams({
    start_date: fmt(start),
    end_date:   fmt(end),
    fields:     'all',
    page_size:  '500',
    page:       '1',
  })

  const res = await fetch(
    `${getApiBase()}/v1/reporting/transactions?${params.toString()}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      cache:   'no-store',
    },
  )

  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Transaction fetch failed (${res.status}): ${text}`)
  }

  const data = await res.json() as {
    transaction_details?: PayPalTransactionDetail[]
  }

  return (data.transaction_details ?? []).map((d): Order => {
    const info  = d.transaction_info
    const payer = d.payer_info
    const name  = payer?.payer_name
      ? `${payer.payer_name.given_name ?? ''} ${payer.payer_name.surname ?? ''}`.trim()
      : ''

    return {
      id:        info.transaction_id,
      status:    mapTransactionStatus(info.transaction_status),
      amount:    parseFloat(info.transaction_amount.value),
      currency:  info.transaction_amount.currency_code,
      customer:  name || payer?.email_address || 'Unknown',
      createdAt: info.transaction_initiation_date,
      intent:    'CAPTURE',
    }
  })
}

// ─── Billing Plans ────────────────────────────────────────────────────────────

interface PayPalBillingCycle {
  pricing_scheme?: { fixed_price?: { value: string; currency_code: string } }
  frequency?:      { interval_unit: string; interval_count: number }
  tenure_type?:    string
}

interface PayPalPlan {
  id:              string
  name:            string
  description?:    string
  status:          string
  billing_cycles?: PayPalBillingCycle[]
  create_time:     string
}

/** Fetch all active billing plans from /v1/billing/plans. */
export async function fetchPayPalPlans(token: string): Promise<BillingPlan[]> {
  const res = await fetch(
    `${getApiBase()}/v1/billing/plans?page_size=20&page=1&status=ACTIVE`,
    {
      headers: { Authorization: `Bearer ${token}` },
      cache:   'no-store',
    },
  )

  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Plans fetch failed (${res.status}): ${text}`)
  }

  const data = await res.json() as { plans?: PayPalPlan[] }

  return (data.plans ?? []).map((p): BillingPlan => {
    // Prefer the REGULAR billing cycle, fall back to first
    const cycle = p.billing_cycles?.find((c) => c.tenure_type === 'REGULAR')
      ?? p.billing_cycles?.[0]

    const price    = parseFloat(cycle?.pricing_scheme?.fixed_price?.value ?? '0')
    const currency = cycle?.pricing_scheme?.fixed_price?.currency_code ?? 'USD'
    const interval = (cycle?.frequency?.interval_unit ?? 'MONTH') as BillingPlan['interval']

    return {
      id:            p.id,
      name:          p.name,
      description:   p.description ?? '',
      price,
      currency,
      interval,
      intervalCount: cycle?.frequency?.interval_count ?? 1,
      subscribers:   0, // PayPal plans API doesn't expose subscriber count
      status:        p.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE',
      createdAt:     p.create_time,
    }
  })
}

// ─── Webhook Endpoints ────────────────────────────────────────────────────────

interface PayPalWebhook {
  id:           string
  url:          string
  event_types?: Array<{ name: string }>
  create_time?: string
}

/** Fetch all registered webhook endpoints from /v1/notifications/webhooks. */
export async function fetchPayPalWebhookEndpoints(
  token: string,
): Promise<WebhookEndpoint[]> {
  const res = await fetch(`${getApiBase()}/v1/notifications/webhooks`, {
    headers: { Authorization: `Bearer ${token}` },
    cache:   'no-store',
  })

  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Webhook endpoints fetch failed (${res.status}): ${text}`)
  }

  const data = await res.json() as { webhooks?: PayPalWebhook[] }

  return (data.webhooks ?? []).map((w): WebhookEndpoint => ({
    id:        w.id,
    url:       w.url,
    events:    w.event_types?.map((e) => e.name) ?? [],
    createdAt: w.create_time ?? new Date().toISOString(),
  }))
}

/**
 * Delete a registered webhook endpoint from the PayPal app.
 * Called from the Studio webhooks page to clean up orphaned tunnel endpoints.
 */
export async function deletePayPalWebhookEndpoint(
  token: string,
  webhookId: string,
): Promise<void> {
  const res = await fetch(
    `${getApiBase()}/v1/notifications/webhooks/${webhookId}`,
    {
      method:  'DELETE',
      headers: { Authorization: `Bearer ${token}` },
      cache:   'no-store',
    },
  )

  // 204 = deleted, 404 = already gone — both are acceptable
  if (!res.ok && res.status !== 404) {
    const text = await res.text()
    throw new Error(`Webhook delete failed (${res.status}): ${text}`)
  }
}

// ─── Webhook Events ───────────────────────────────────────────────────────────

interface PayPalWebhookEvent {
  id:            string
  event_type:    string
  resource_type: string
  create_time:   string
  resource:      Record<string, unknown>
}

/**
 * Fetch recent webhook events from /v1/notifications/webhooks-events.
 * These are PayPal-side delivery records, distinct from Studio's received events.
 */
export async function fetchPayPalWebhookEvents(
  token: string,
): Promise<WebhookEvent[]> {
  const res = await fetch(
    `${getApiBase()}/v1/notifications/webhooks-events?page_size=50`,
    {
      headers: { Authorization: `Bearer ${token}` },
      cache:   'no-store',
    },
  )

  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Webhook events fetch failed (${res.status}): ${text}`)
  }

  const data = await res.json() as { events?: PayPalWebhookEvent[] }

  return (data.events ?? []).map((e): WebhookEvent => ({
    id:           e.id,
    type:         e.event_type,
    status:       'DELIVERED',
    resourceId:   String((e.resource as Record<string, unknown>).id ?? e.id),
    resourceType: e.resource_type,
    timestamp:    e.create_time,
    retries:      0,
    payload:      e.resource,
    attempts:     [],
  }))
}
