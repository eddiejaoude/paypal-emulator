/**
 * Sync store — SQLite-backed storage for PayPal-synced data and sync metadata.
 *
 * Pattern:
 *   - lib/paypal.ts checks these tables first, falls back to mock if empty
 *   - Sync Server Actions call replace* functions to populate
 *   - clearAllSyncedData() returns pages to mock mode
 */

import { db, ensureSchema } from './db'
import type { Order, BillingPlan, WebhookEndpoint } from '@/types'

// ─── Types ────────────────────────────────────────────────────────────────────

export type SyncDataType =
  | 'transactions'
  | 'plans'
  | 'webhook_endpoints'
  | 'webhook_events'

export interface SyncMeta {
  dataType: SyncDataType
  lastSynced: string | null
  recordCount: number
}

// ─── Sync metadata ────────────────────────────────────────────────────────────

const ALL_TYPES: SyncDataType[] = [
  'transactions',
  'plans',
  'webhook_endpoints',
  'webhook_events',
]

/** Returns sync status for all four data types, including never-synced ones. */
export async function getAllSyncMeta(): Promise<SyncMeta[]> {
  await ensureSchema()
  const result = await db.execute(`SELECT * FROM sync_meta`)
  const map = new Map<string, SyncMeta>()
  for (const row of result.rows) {
    const dt = String(row.data_type) as SyncDataType
    map.set(dt, {
      dataType: dt,
      lastSynced: row.last_synced ? String(row.last_synced) : null,
      recordCount: Number(row.record_count),
    })
  }
  // Ensure all four types are always returned, even if never synced
  return ALL_TYPES.map(
    (t) => map.get(t) ?? { dataType: t, lastSynced: null, recordCount: 0 },
  )
}

/** Upsert a sync record for a data type, stamping the current time. */
export async function setSyncMeta(
  dataType: SyncDataType,
  recordCount: number,
): Promise<void> {
  await ensureSchema()
  await db.execute({
    sql: `INSERT OR REPLACE INTO sync_meta (data_type, last_synced, record_count)
          VALUES (?, ?, ?)`,
    args: [dataType, new Date().toISOString(), recordCount],
  })
}

/** Returns true if at least one sync has ever been completed. */
export async function hasSynced(): Promise<boolean> {
  await ensureSchema()
  const result = await db.execute(
    `SELECT 1 FROM sync_meta WHERE last_synced IS NOT NULL LIMIT 1`,
  )
  return result.rows.length > 0
}

/** Wipe all sync timestamps — pages return to mock data. */
export async function clearSyncMeta(): Promise<void> {
  await ensureSchema()
  await db.execute(`DELETE FROM sync_meta`)
}

// ─── Config ───────────────────────────────────────────────────────────────────

/** Read a studio config value, returning defaultValue if not set. */
export async function getConfig(key: string, defaultValue: string): Promise<string> {
  await ensureSchema()
  const result = await db.execute({
    sql:  `SELECT value FROM studio_config WHERE key = ? LIMIT 1`,
    args: [key],
  })
  return result.rows[0] ? String(result.rows[0].value) : defaultValue
}

/** Upsert a studio config key/value pair. */
export async function setConfig(key: string, value: string): Promise<void> {
  await ensureSchema()
  await db.execute({
    sql:  `INSERT OR REPLACE INTO studio_config (key, value) VALUES (?, ?)`,
    args: [key, value],
  })
}

// ─── Transactions ─────────────────────────────────────────────────────────────

export async function hasSyncedTransactions(): Promise<boolean> {
  await ensureSchema()
  const result = await db.execute(
    `SELECT last_synced FROM sync_meta WHERE data_type = 'transactions' LIMIT 1`,
  )
  return result.rows.length > 0 && result.rows[0].last_synced !== null
}

export async function replaceTransactions(orders: Order[]): Promise<void> {
  await ensureSchema()
  await db.execute(`DELETE FROM synced_transactions`)
  for (const o of orders) {
    await db.execute({
      sql: `INSERT INTO synced_transactions
              (id, status, amount, currency, customer, created_at, intent, raw)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [o.id, o.status, o.amount, o.currency, o.customer, o.createdAt, o.intent, JSON.stringify(o)],
    })
  }
}

export async function getSyncedTransactions(): Promise<Order[]> {
  await ensureSchema()
  const result = await db.execute(
    `SELECT * FROM synced_transactions ORDER BY created_at DESC`,
  )
  return result.rows.map(
    (row): Order => ({
      id:        String(row.id),
      status:    String(row.status)  as Order['status'],
      amount:    Number(row.amount),
      currency:  String(row.currency),
      customer:  String(row.customer),
      createdAt: String(row.created_at),
      intent:    String(row.intent)  as Order['intent'],
    }),
  )
}

// ─── Plans ────────────────────────────────────────────────────────────────────

export async function hasSyncedPlans(): Promise<boolean> {
  await ensureSchema()
  const result = await db.execute(
    `SELECT last_synced FROM sync_meta WHERE data_type = 'plans' LIMIT 1`,
  )
  return result.rows.length > 0 && result.rows[0].last_synced !== null
}

export async function replacePlans(plans: BillingPlan[]): Promise<void> {
  await ensureSchema()
  await db.execute(`DELETE FROM synced_plans`)
  for (const p of plans) {
    await db.execute({
      sql: `INSERT INTO synced_plans
              (id, name, description, price, currency,
               interval_unit, interval_count, subscribers, status, created_at, raw)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        p.id, p.name, p.description, p.price, p.currency,
        p.interval, p.intervalCount, p.subscribers, p.status, p.createdAt,
        JSON.stringify(p),
      ],
    })
  }
}

export async function getSyncedPlans(): Promise<BillingPlan[]> {
  await ensureSchema()
  const result = await db.execute(
    `SELECT * FROM synced_plans ORDER BY created_at DESC`,
  )
  return result.rows.map(
    (row): BillingPlan => ({
      id:            String(row.id),
      name:          String(row.name),
      description:   String(row.description),
      price:         Number(row.price),
      currency:      String(row.currency),
      interval:      String(row.interval_unit) as BillingPlan['interval'],
      intervalCount: Number(row.interval_count),
      subscribers:   Number(row.subscribers),
      status:        String(row.status) as BillingPlan['status'],
      createdAt:     String(row.created_at),
    }),
  )
}

// ─── Webhook endpoints ────────────────────────────────────────────────────────

export async function hasSyncedWebhookEndpoints(): Promise<boolean> {
  await ensureSchema()
  const result = await db.execute(
    `SELECT last_synced FROM sync_meta WHERE data_type = 'webhook_endpoints' LIMIT 1`,
  )
  return result.rows.length > 0 && result.rows[0].last_synced !== null
}

export async function replaceWebhookEndpoints(
  endpoints: WebhookEndpoint[],
): Promise<void> {
  await ensureSchema()
  await db.execute(`DELETE FROM synced_webhook_endpoints`)
  for (const e of endpoints) {
    await db.execute({
      sql: `INSERT INTO synced_webhook_endpoints (id, url, events, created_at, raw)
            VALUES (?, ?, ?, ?, ?)`,
      args: [e.id, e.url, JSON.stringify(e.events), e.createdAt, JSON.stringify(e)],
    })
  }
}

export async function getSyncedWebhookEndpoints(): Promise<WebhookEndpoint[]> {
  await ensureSchema()
  const result = await db.execute(
    `SELECT * FROM synced_webhook_endpoints ORDER BY created_at DESC`,
  )
  return result.rows.map(
    (row): WebhookEndpoint => ({
      id:        String(row.id),
      url:       String(row.url),
      events:    JSON.parse(String(row.events)) as string[],
      createdAt: String(row.created_at),
    }),
  )
}

// ─── Clear all ────────────────────────────────────────────────────────────────

/**
 * Wipe all synced PayPal data + sync timestamps.
 * Pages automatically return to mock data after this.
 * Does NOT touch webhook_events (received events stay intact).
 */
export async function clearAllSyncedData(): Promise<void> {
  await ensureSchema()
  await db.batch(
    [
      `DELETE FROM synced_transactions`,
      `DELETE FROM synced_plans`,
      `DELETE FROM synced_webhook_endpoints`,
      `DELETE FROM sync_meta`,
    ],
    'write',
  )
}
