import "server-only";

import { createClient, type Client } from "@libsql/client";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import {
  type DbEnv,
  adoptLegacyState,
  envForDataSource,
  resolveDbEnv,
} from "./state-store";

/**
 * LibSQL (SQLite) client for PayPal Studio — one database file PER environment.
 *
 * Each of offline / sandbox / live gets its own file in the data dir
 * (offline.db, sandbox.db, live.db), so switching modes just switches files and
 * never destroys anything. This matters because subscribers cannot be
 * re-fetched — PayPal has no list-subscribers API; they only accumulate from
 * BILLING.SUBSCRIPTION.* webhook deliveries — so a shared file that got wiped
 * on a mode switch permanently lost real data.
 *
 * Clear one environment any time with: rm .studio/<env>.db
 *
 * getDb() opens the file for the CURRENT environment (resolved from the shared
 * state file). getDbForEnv() / withDbEnv() open an EXPLICIT one — used by the
 * webhook route so a real sandbox delivery arriving while the UI is offline is
 * still written to sandbox.db, not misfiled or dropped.
 */

// STUDIO_DATA_DIR overrides the storage location — the e2e suite uses it so
// tests run against a throwaway directory instead of the developer's data.
const DATA_DIR = join(process.cwd(), process.env.STUDIO_DATA_DIR || ".studio");

const ALL_ENVS: DbEnv[] = ["offline", "sandbox", "live"];

/** Absolute path to an environment's SQLite file. */
function envDbPath(env: DbEnv): string {
  return join(DATA_DIR, `${env}.db`);
}

/**
 * True when an environment's database file exists on disk. A pure probe — it
 * never opens (and therefore never creates) the file, so callers can ask
 * "has this environment ever been used?" without side effects.
 */
export function envDbExists(env: DbEnv): boolean {
  return existsSync(envDbPath(env));
}

/** The pre-per-environment layout: one shared file for everything. */
const LEGACY_DB_PATH = join(DATA_DIR, "events.db");

// ─── Connection cache ──────────────────────────────────────────────────────
//
// One client per environment, cached on globalThis so Next.js hot reloads in
// dev don't open a fresh connection to each file on every reload.

declare global {
  var __studioDbs: Map<DbEnv, Client> | undefined;
}

const clients: Map<DbEnv, Client> = globalThis.__studioDbs ?? new Map();
if (process.env.NODE_ENV !== "production") {
  globalThis.__studioDbs = clients;
}

const schemaReady = new Set<DbEnv>();

// ─── Explicit-environment override ─────────────────────────────────────────
//
// AsyncLocalStorage lets a request pin the target environment for the duration
// of a callback without threading it through every store function. getDb()
// prefers the pinned value over the on-screen mode.

const envOverride = new AsyncLocalStorage<DbEnv>();

/** Run fn with every getDb() inside it targeting `env`, regardless of mode. */
export function withDbEnv<T>(env: DbEnv, fn: () => T): T {
  return envOverride.run(env, fn);
}

function currentEnv(): DbEnv {
  return envOverride.getStore() ?? resolveDbEnv();
}

// ─── Client factory ────────────────────────────────────────────────────────

async function openDb(env: DbEnv): Promise<Client> {
  await migrateLegacyDb();
  let client = clients.get(env);
  if (!client) {
    mkdirSync(DATA_DIR, { recursive: true });
    client = createClient({ url: `file:${envDbPath(env)}` });
    clients.set(env, client);
  }
  if (!schemaReady.has(env)) {
    await ensureSchema(client);
    schemaReady.add(env);
  }
  return client;
}

/**
 * The client for the current environment (mode, or an active withDbEnv
 * override), schema ensured. This is what almost every store function wants —
 * call it in place of the old `db` singleton + `await ensureSchema()`.
 *
 * Migration runs BEFORE resolving the current environment: adopting a legacy
 * events.db writes the persisted data source into state.json, and the env is
 * read from there — so an upgrading developer lands in the mode they left.
 */
export async function getDb(): Promise<Client> {
  await migrateLegacyDb();
  return openDb(currentEnv());
}

/** The client for an EXPLICIT environment — for routing by what data IS. */
export async function getDbForEnv(env: DbEnv): Promise<Client> {
  return openDb(env);
}

// ─── Legacy migration ──────────────────────────────────────────────────────

let migrationPromise: Promise<{ migrated: boolean; adoptedAs?: DbEnv }> | null =
  null;

/**
 * One-time adoption of a pre-per-environment events.db. If a legacy file exists
 * and no per-env file does yet, read the data source it persisted, move the
 * shared settings into state.json, and rename the file to whichever environment
 * that data source belongs to. The OTHER environment then starts fresh.
 *
 * Renaming (not copying, not deleting) is deliberate: the legacy file may hold
 * real subscribers that PayPal can never hand back, so it is never discarded.
 *
 * Idempotent and safe to await at the top of every openDb(). Memoized as ONE
 * shared promise: a first boot fires many getDb() calls concurrently, and every
 * one of them must wait for the adoption (the rename especially) to FINISH —
 * a caller that skipped ahead could open a fresh env file that the rename then
 * replaces on disk, leaving its connection writing to an orphaned inode.
 */
export function migrateLegacyDb(): Promise<{
  migrated: boolean;
  adoptedAs?: DbEnv;
}> {
  if (migrationPromise) {
    // Later callers still await completion; only the first reports the result.
    return migrationPromise.then(() => ({ migrated: false }));
  }
  migrationPromise = doMigrateLegacyDb();
  return migrationPromise;
}

async function doMigrateLegacyDb(): Promise<{
  migrated: boolean;
  adoptedAs?: DbEnv;
}> {
  // Already on the new layout, or nothing to adopt.
  const anyEnvDb = ALL_ENVS.some((e) => existsSync(envDbPath(e)));
  if (anyEnvDb || !existsSync(LEGACY_DB_PATH)) return { migrated: false };

  // Recover the persisted data source + shared settings from the legacy file.
  let legacyDataSource: string | null = null;
  const legacyConfig: Record<string, string> = {};
  try {
    const legacy = createClient({ url: `file:${LEGACY_DB_PATH}` });
    const res = await legacy.execute(`SELECT key, value FROM studio_config`);
    for (const row of res.rows) {
      legacyConfig[String(row.key)] = String(row.value);
    }
    legacy.close();
    legacyDataSource = legacyConfig.data_source ?? null;
  } catch {
    // No studio_config table (a very old file) — adopt by env defaults below.
  }

  const dataSource =
    legacyDataSource === "mock" || legacyDataSource === "real"
      ? legacyDataSource
      : null;
  const adoptedAs = envForDataSource(dataSource);

  adoptLegacyState(dataSource, legacyConfig);
  renameSync(LEGACY_DB_PATH, envDbPath(adoptedAs));

  return { migrated: true, adoptedAs };
}

// ─── Schema ──────────────────────────────────────────────────────────────────

/**
 * Creates tables and indexes on a client. Called once per environment file the
 * first time it's opened.
 */
export async function ensureSchema(db: Client): Promise<void> {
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

      // Sync run history — one row per syncAll() / seed call, shown on the Sync History page.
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

  // Column migrations — no-ops on a freshly-created file (the CREATE TABLEs
  // above already have every column), but they upgrade an adopted legacy
  // events.db that was created before these columns existed.
  const addColumn = async (sql: string) => {
    try {
      await db.execute(sql);
    } catch {
      // Column already exists — no-op.
    }
  };
  await addColumn(
    `ALTER TABLE sync_runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'sync'`,
  );
  await addColumn(
    `ALTER TABLE webhook_events ADD COLUMN verification TEXT NOT NULL DEFAULT 'unverified'`,
  );
  await addColumn(
    `ALTER TABLE synced_transactions ADD COLUMN customer_name TEXT NOT NULL DEFAULT ''`,
  );
  await addColumn(`ALTER TABLE synced_transactions ADD COLUMN fee REAL`);
  await addColumn(
    `ALTER TABLE synced_transactions ADD COLUMN paypal_order_id TEXT`,
  );
  await addColumn(
    `ALTER TABLE synced_transactions ADD COLUMN refunded_amount REAL NOT NULL DEFAULT 0`,
  );
  await addColumn(`ALTER TABLE synced_plans ADD COLUMN trial_price REAL`);
  await addColumn(`ALTER TABLE synced_plans ADD COLUMN trial_days INTEGER`);
  await addColumn(`ALTER TABLE subscribers ADD COLUMN trial_ends_at TEXT`);
}
