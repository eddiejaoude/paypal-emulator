import "server-only";

import { createClient, type Client } from "@libsql/client";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * LibSQL (SQLite) client for PayPal Studio.
 *
 * Data lives at .studio/events.db — gitignored, persists across restarts.
 * Clear it any time with: rm .studio/events.db
 *
 * The singleton pattern prevents Next.js hot reloads from opening multiple
 * connections during development.
 */

// STUDIO_DATA_DIR overrides the storage location — the e2e suite uses it so
// tests run against a throwaway database instead of the developer's data.
const DB_DIR = join(process.cwd(), process.env.STUDIO_DATA_DIR || ".studio");
const DB_URL = `file:${join(DB_DIR, "events.db")}`;

// Extend globalThis so the singleton survives hot reloads in dev
declare global {
  var __studioDb: Client | undefined;
}

function createDb(): Client {
  mkdirSync(DB_DIR, { recursive: true });
  return createClient({ url: DB_URL });
}

export const db: Client = globalThis.__studioDb ?? createDb();

if (process.env.NODE_ENV !== "production") {
  globalThis.__studioDb = db;
}

// ─── Schema ──────────────────────────────────────────────────────────────────

let schemaInitialised = false;

/**
 * Creates tables and indexes on first call. Subsequent calls are no-ops.
 * Call this at the top of any store function that touches the DB.
 */
export async function ensureSchema(): Promise<void> {
  if (schemaInitialised) return;
  await db.batch(
    [
      // Received webhook events + forward attempt log
      `CREATE TABLE IF NOT EXISTS webhook_events (
        id           TEXT PRIMARY KEY,
        type         TEXT NOT NULL,
        received_at  TEXT NOT NULL,
        headers      TEXT NOT NULL DEFAULT '{}',
        raw_body     TEXT NOT NULL DEFAULT '',
        forwarded    INTEGER NOT NULL DEFAULT 0,
        attempts     TEXT NOT NULL DEFAULT '[]',
        verification TEXT NOT NULL DEFAULT 'unverified'
      )`,
      `CREATE INDEX IF NOT EXISTS idx_we_received_at ON webhook_events (received_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_we_type        ON webhook_events (type)`,

      // Sync metadata — one row per data type, tracks last sync time + count
      `CREATE TABLE IF NOT EXISTS sync_meta (
        data_type    TEXT PRIMARY KEY,
        last_synced  TEXT,
        record_count INTEGER NOT NULL DEFAULT 0
      )`,

      // Synced PayPal transactions (used by Orders page).
      // customer = payer email (identity/join key); customer_name = display name.
      `CREATE TABLE IF NOT EXISTS synced_transactions (
        id              TEXT PRIMARY KEY,
        status          TEXT NOT NULL,
        amount          REAL NOT NULL,
        currency        TEXT NOT NULL,
        fee             REAL,
        paypal_order_id TEXT,
        refunded_amount REAL NOT NULL DEFAULT 0,
        customer        TEXT NOT NULL DEFAULT '',
        customer_name   TEXT NOT NULL DEFAULT '',
        created_at      TEXT NOT NULL,
        intent          TEXT NOT NULL DEFAULT 'CAPTURE',
        raw             TEXT NOT NULL DEFAULT '{}'
      )`,
      `CREATE INDEX IF NOT EXISTS idx_st_created_at ON synced_transactions (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_st_customer   ON synced_transactions (customer)`,

      // Synced billing plans (used by Subscriptions page)
      `CREATE TABLE IF NOT EXISTS synced_plans (
        id             TEXT PRIMARY KEY,
        name           TEXT NOT NULL,
        description    TEXT NOT NULL DEFAULT '',
        price          REAL NOT NULL,
        currency       TEXT NOT NULL,
        interval_unit  TEXT NOT NULL DEFAULT 'MONTH',
        interval_count INTEGER NOT NULL DEFAULT 1,
        subscribers    INTEGER NOT NULL DEFAULT 0,
        status         TEXT NOT NULL DEFAULT 'ACTIVE',
        trial_price    REAL,
        trial_days     INTEGER,
        created_at     TEXT NOT NULL,
        raw            TEXT NOT NULL DEFAULT '{}'
      )`,

      // Catalog products — parents of billing plans. Populated by
      // catalog-as-code apply (and the emulator's create-product endpoint).
      `CREATE TABLE IF NOT EXISTS synced_products (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        type        TEXT NOT NULL DEFAULT 'SERVICE',
        category    TEXT NOT NULL DEFAULT 'SOFTWARE',
        created_at  TEXT NOT NULL,
        raw         TEXT NOT NULL DEFAULT '{}'
      )`,

      // Synced registered PayPal webhook endpoints
      `CREATE TABLE IF NOT EXISTS synced_webhook_endpoints (
        id         TEXT PRIMARY KEY,
        url        TEXT NOT NULL,
        events     TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        raw        TEXT NOT NULL DEFAULT '{}'
      )`,

      // Studio config key/value store (sync_days etc.)
      `CREATE TABLE IF NOT EXISTS studio_config (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,

      // Subscribers — populated in real time from BILLING.SUBSCRIPTION.* webhook events.
      // PayPal has no list-all-subscribers endpoint; this table is the only source of truth.
      `CREATE TABLE IF NOT EXISTS subscribers (
        id                TEXT PRIMARY KEY,
        plan_id           TEXT NOT NULL DEFAULT '',
        plan_name         TEXT NOT NULL DEFAULT '',
        email             TEXT NOT NULL DEFAULT '',
        status            TEXT NOT NULL DEFAULT 'ACTIVE',
        next_billing_date TEXT NOT NULL DEFAULT '—',
        amount            REAL NOT NULL DEFAULT 0,
        currency          TEXT NOT NULL DEFAULT 'USD',
        trial_ends_at     TEXT,
        created_at        TEXT NOT NULL,
        raw               TEXT NOT NULL DEFAULT '{}'
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sub_plan_id    ON subscribers (plan_id)`,
      `CREATE INDEX IF NOT EXISTS idx_sub_created_at ON subscribers (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_sub_email      ON subscribers (email)`,

      // Disputes — offline-simulated Customer Disputes v1 records
      `CREATE TABLE IF NOT EXISTS disputes (
        id               TEXT PRIMARY KEY,
        transaction_id   TEXT NOT NULL,
        order_id         TEXT NOT NULL,
        reason           TEXT NOT NULL,
        status           TEXT NOT NULL DEFAULT 'WAITING_FOR_SELLER_RESPONSE',
        life_cycle_stage TEXT NOT NULL DEFAULT 'INQUIRY',
        outcome          TEXT,
        amount           REAL NOT NULL DEFAULT 0,
        currency         TEXT NOT NULL DEFAULT 'USD',
        customer         TEXT NOT NULL DEFAULT '',
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_disp_updated_at ON disputes (updated_at DESC)`,

      // Recorded API requests — everything proxied through /api/paypal
      `CREATE TABLE IF NOT EXISTS api_logs (
        id               TEXT PRIMARY KEY,
        method           TEXT NOT NULL,
        path             TEXT NOT NULL,
        status           INTEGER NOT NULL,
        duration_ms      INTEGER NOT NULL,
        target           TEXT NOT NULL DEFAULT 'emulator',
        debug_id         TEXT,
        request_headers  TEXT NOT NULL DEFAULT '{}',
        request_body     TEXT NOT NULL DEFAULT '',
        response_body    TEXT NOT NULL DEFAULT '',
        created_at       TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_al_created_at ON api_logs (created_at DESC)`,

      // Sync run history — one row per syncAll() / loadMockData() call, shown on the Sync History page.
      `CREATE TABLE IF NOT EXISTS sync_runs (
        id          TEXT PRIMARY KEY,
        started_at  TEXT NOT NULL,
        finished_at TEXT,
        success     INTEGER NOT NULL DEFAULT 1,
        error       TEXT,
        counts      TEXT NOT NULL DEFAULT '{}',
        kind        TEXT NOT NULL DEFAULT 'sync'
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sr_started_at ON sync_runs (started_at DESC)`,
    ],
    "write",
  );
  // Migration: add 'kind' column to any existing sync_runs table created before this change
  try {
    await db.execute(
      `ALTER TABLE sync_runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'sync'`,
    );
  } catch {
    // Column already exists — no-op
  }
  // Migration: signature verification result on received webhook events
  try {
    await db.execute(
      `ALTER TABLE webhook_events ADD COLUMN verification TEXT NOT NULL DEFAULT 'unverified'`,
    );
  } catch {
    // Column already exists — no-op
  }
  // Migration: payer display name split out of the customer identity column
  try {
    await db.execute(
      `ALTER TABLE synced_transactions ADD COLUMN customer_name TEXT NOT NULL DEFAULT ''`,
    );
  } catch {
    // Column already exists — no-op
  }
  // Migration: PayPal fee + genuine order reference on synced transactions
  try {
    await db.execute(`ALTER TABLE synced_transactions ADD COLUMN fee REAL`);
  } catch {
    // Column already exists — no-op
  }
  try {
    await db.execute(
      `ALTER TABLE synced_transactions ADD COLUMN paypal_order_id TEXT`,
    );
  } catch {
    // Column already exists — no-op
  }
  // Migration: running refunded total for partial refunds
  try {
    await db.execute(
      `ALTER TABLE synced_transactions ADD COLUMN refunded_amount REAL NOT NULL DEFAULT 0`,
    );
  } catch {
    // Column already exists — no-op
  }
  // Migration: trial support (plan trial cycle + subscriber trial window)
  try {
    await db.execute(`ALTER TABLE synced_plans ADD COLUMN trial_price REAL`);
  } catch {
    // Column already exists — no-op
  }
  try {
    await db.execute(`ALTER TABLE synced_plans ADD COLUMN trial_days INTEGER`);
  } catch {
    // Column already exists — no-op
  }
  try {
    await db.execute(`ALTER TABLE subscribers ADD COLUMN trial_ends_at TEXT`);
  } catch {
    // Column already exists — no-op
  }
  schemaInitialised = true;
}
