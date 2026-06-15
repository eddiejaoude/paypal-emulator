import { createClient, type Client } from '@libsql/client'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * LibSQL (SQLite) client for PayPal Studio.
 *
 * Data lives at .studio/events.db — gitignored, persists across restarts.
 * Clear it any time with: rm .studio/events.db
 *
 * The singleton pattern prevents Next.js hot reloads from opening multiple
 * connections during development.
 */

const DB_DIR = join(process.cwd(), '.studio')
const DB_URL = `file:${join(DB_DIR, 'events.db')}`

// Extend globalThis so the singleton survives hot reloads in dev
declare global {
  // eslint-disable-next-line no-var
  var __studioDb: Client | undefined
}

function createDb(): Client {
  mkdirSync(DB_DIR, { recursive: true })
  return createClient({ url: DB_URL })
}

export const db: Client = globalThis.__studioDb ?? createDb()

if (process.env.NODE_ENV !== 'production') {
  globalThis.__studioDb = db
}

// ─── Schema ──────────────────────────────────────────────────────────────────

let schemaInitialised = false

/**
 * Creates tables and indexes on first call. Subsequent calls are no-ops.
 * Call this at the top of any store function that touches the DB.
 */
export async function ensureSchema(): Promise<void> {
  if (schemaInitialised) return
  await db.batch(
    [
      // Received webhook events + forward attempt log
      `CREATE TABLE IF NOT EXISTS webhook_events (
        id          TEXT PRIMARY KEY,
        type        TEXT NOT NULL,
        received_at TEXT NOT NULL,
        headers     TEXT NOT NULL DEFAULT '{}',
        raw_body    TEXT NOT NULL DEFAULT '',
        forwarded   INTEGER NOT NULL DEFAULT 0,
        attempts    TEXT NOT NULL DEFAULT '[]'
      )`,
      `CREATE INDEX IF NOT EXISTS idx_we_received_at ON webhook_events (received_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_we_type        ON webhook_events (type)`,
    ],
    'write',
  )
  schemaInitialised = true
}
