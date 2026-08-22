/**
 * Sync store — SQLite-backed storage for PayPal-synced data and sync metadata.
 *
 * Pattern:
 *   - lib/paypal.ts checks these tables first, falls back to mock if empty
 *   - Sync Server Actions call replace* functions to populate
 *   - clearAllSyncedData() returns pages to mock mode
 */

import "server-only";

import type { Row } from "@libsql/client";
import { db, ensureSchema } from "./db";
import type {
  Order,
  BillingPlan,
  Product,
  WebhookEndpoint,
  Subscriber,
  CurrencyBreakdown,
  CurrencyTotal,
} from "@/types";

// ─── Types ────────────────────────────────────────────────────────────────────

export type SyncDataType =
  | "transactions"
  | "plans"
  | "webhook_endpoints"
  | "webhook_events";

export interface SyncMeta {
  dataType: SyncDataType;
  lastSynced: string | null;
  recordCount: number;
}

// ─── Row validation ──────────────────────────────────────────────────────────
//
// Rows are self-written, but a bare `as` cast would let a value written by an
// older build masquerade as a valid union member and surface as broken UI far
// from the cause. Unknown values fall back to a safe default instead.

function parseEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  const s = String(value);
  return (allowed as readonly string[]).includes(s) ? (s as T) : fallback;
}

const ORDER_STATUSES: readonly Order["status"][] = [
  "COMPLETED",
  "PENDING",
  "APPROVED",
  "AUTHORIZED",
  "VOIDED",
  "REFUNDED",
  "PARTIALLY_REFUNDED",
  "PENDING_SETTLEMENT",
  "DECLINED",
];
const ORDER_INTENTS: readonly Order["intent"][] = ["CAPTURE", "AUTHORIZE"];
const PLAN_STATUSES: readonly BillingPlan["status"][] = ["ACTIVE", "INACTIVE"];
const PLAN_INTERVALS: readonly BillingPlan["interval"][] = [
  "MONTH",
  "YEAR",
  "WEEK",
  "DAY",
];
const SUBSCRIBER_STATUSES: readonly Subscriber["status"][] = [
  "APPROVAL_PENDING",
  "ACTIVE",
  "SUSPENDED",
  "CANCELLED",
  "PENDING",
];

// ─── Sync metadata ────────────────────────────────────────────────────────────

const ALL_TYPES: SyncDataType[] = [
  "transactions",
  "plans",
  "webhook_endpoints",
  "webhook_events",
];

/** Returns sync status for all four data types, including never-synced ones. */
export async function getAllSyncMeta(): Promise<SyncMeta[]> {
  await ensureSchema();
  const result = await db.execute(`SELECT * FROM sync_meta`);
  const map = new Map<string, SyncMeta>();
  for (const row of result.rows) {
    const dt = String(row.data_type) as SyncDataType;
    map.set(dt, {
      dataType: dt,
      lastSynced: row.last_synced ? String(row.last_synced) : null,
      recordCount: Number(row.record_count),
    });
  }
  // Ensure all four types are always returned, even if never synced
  return ALL_TYPES.map(
    (t) => map.get(t) ?? { dataType: t, lastSynced: null, recordCount: 0 },
  );
}

/** Upsert a sync record for a data type, stamping the current time. */
export async function setSyncMeta(
  dataType: SyncDataType,
  recordCount: number,
): Promise<void> {
  await ensureSchema();
  await db.execute({
    sql: `INSERT OR REPLACE INTO sync_meta (data_type, last_synced, record_count)
          VALUES (?, ?, ?)`,
    args: [dataType, new Date().toISOString(), recordCount],
  });
}

/** Returns true if at least one sync has ever been completed. */
export async function hasSynced(): Promise<boolean> {
  await ensureSchema();
  const result = await db.execute(
    `SELECT 1 FROM sync_meta WHERE last_synced IS NOT NULL LIMIT 1`,
  );
  return result.rows.length > 0;
}

/** Wipe all sync timestamps — pages return to mock data. */
export async function clearSyncMeta(): Promise<void> {
  await ensureSchema();
  await db.execute(`DELETE FROM sync_meta`);
}

// ─── Config ───────────────────────────────────────────────────────────────────

/** Read a studio config value, returning defaultValue if not set. */
export async function getConfig(
  key: string,
  defaultValue: string,
): Promise<string> {
  await ensureSchema();
  const result = await db.execute({
    sql: `SELECT value FROM studio_config WHERE key = ? LIMIT 1`,
    args: [key],
  });
  return result.rows[0] ? String(result.rows[0].value) : defaultValue;
}

/** Upsert a studio config key/value pair. */
export async function setConfig(key: string, value: string): Promise<void> {
  await ensureSchema();
  await db.execute({
    sql: `INSERT OR REPLACE INTO studio_config (key, value) VALUES (?, ?)`,
    args: [key, value],
  });
}

// ─── Data source ────────────────────────────────────────────────────────────
//
// Which dataset the dashboard + emulator are pointed at. "mock" forces offline
// behaviour even when credentials are present (so loading sample data never
// fires real API calls); "real" means use the live PayPal credentials. Unset
// falls back to credential-based detection.

export type DataSource = "mock" | "real";

/** Returns the persisted data source, or null if it has never been set. */
export async function getDataSource(): Promise<DataSource | null> {
  const v = await getConfig("data_source", "");
  return v === "mock" || v === "real" ? v : null;
}

/** Persist the active data source. */
export async function setDataSource(value: DataSource): Promise<void> {
  await setConfig("data_source", value);
}

// ─── Studio-owned tunnel webhooks ─────────────────────────────────────────────
//
// Ids of the PayPal webhook endpoints Studio itself registered for its
// Quick Tunnel, persisted so cleanup across restarts can prove ownership.
// Cleanup must NEVER key off the URL shape (*.trycloudflare.com) alone —
// teammates and other tools use Quick Tunnels against the same PayPal app,
// and deleting their endpoints breaks them silently.

const TUNNEL_WEBHOOKS_KEY = "studio_tunnel_webhook_ids";

export async function getOwnedTunnelWebhookIds(): Promise<string[]> {
  const v = await getConfig(TUNNEL_WEBHOOKS_KEY, "[]");
  try {
    const arr: unknown = JSON.parse(v);
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

export async function addOwnedTunnelWebhookId(id: string): Promise<void> {
  const ids = await getOwnedTunnelWebhookIds();
  if (!ids.includes(id)) ids.push(id);
  await setConfig(TUNNEL_WEBHOOKS_KEY, JSON.stringify(ids));
}

export async function removeOwnedTunnelWebhookId(id: string): Promise<void> {
  const ids = await getOwnedTunnelWebhookIds();
  await setConfig(
    TUNNEL_WEBHOOKS_KEY,
    JSON.stringify(ids.filter((x) => x !== id)),
  );
}

// ─── Transactions ─────────────────────────────────────────────────────────────

export async function hasSyncedTransactions(): Promise<boolean> {
  await ensureSchema();
  const result = await db.execute(
    `SELECT last_synced FROM sync_meta WHERE data_type = 'transactions' LIMIT 1`,
  );
  return result.rows.length > 0 && result.rows[0].last_synced !== null;
}

export async function replaceTransactions(orders: Order[]): Promise<void> {
  await ensureSchema();
  // One batch = one transaction: readers never see a half-replaced table,
  // and a mid-sync failure rolls back to the previous dataset.
  await db.batch(
    [
      `DELETE FROM synced_transactions`,
      ...orders.map((o) => ({
        sql: `INSERT INTO synced_transactions
                (id, status, amount, currency, fee, paypal_order_id, refunded_amount, customer, customer_name, created_at, intent, raw)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          o.id,
          o.status,
          o.amount,
          o.currency,
          o.fee ?? null,
          o.paypalOrderId ?? null,
          o.refundedAmount ?? 0,
          o.customer,
          o.customerName ?? "",
          o.createdAt,
          o.intent,
          JSON.stringify(o),
        ],
      })),
    ],
    "write",
  );
}

/**
 * The columns the Order mapper actually reads. The `raw` JSON column is a
 * write-only archive of the original API object — selecting it would roughly
 * double the bytes read on every scan for data nothing consumes.
 */
const ORDER_COLUMNS =
  "id, status, amount, currency, fee, paypal_order_id, refunded_amount, customer, customer_name, created_at, intent";

function rowToOrder(row: Row): Order {
  return {
    id: String(row.id),
    status: parseEnum(row.status, ORDER_STATUSES, "PENDING"),
    amount: Number(row.amount),
    currency: String(row.currency),
    fee: row.fee == null ? undefined : Number(row.fee),
    refundedAmount: Number(row.refunded_amount ?? 0) || undefined,
    paypalOrderId: row.paypal_order_id
      ? String(row.paypal_order_id)
      : undefined,
    customer: String(row.customer),
    customerName: row.customer_name ? String(row.customer_name) : undefined,
    createdAt: String(row.created_at),
    intent: parseEnum(row.intent, ORDER_INTENTS, "CAPTURE"),
  };
}

export async function getSyncedTransactions(): Promise<Order[]> {
  await ensureSchema();
  const result = await db.execute(
    `SELECT ${ORDER_COLUMNS} FROM synced_transactions ORDER BY created_at DESC`,
  );
  return result.rows.map(rowToOrder);
}

/** True if the transactions table has at least one row — a cheap emptiness
 * probe (no full scan) for the offline seed self-heal. */
export async function hasAnyTransactions(): Promise<boolean> {
  await ensureSchema();
  const result = await db.execute(`SELECT 1 FROM synced_transactions LIMIT 1`);
  return result.rows.length > 0;
}

/** Search / date-range filters for the Orders list. */
export interface TransactionFilters {
  /** Substring match against order id, customer email, and display name. */
  q?: string;
  /** Inclusive ISO dates (yyyy-mm-dd). */
  from?: string;
  to?: string;
}

function transactionWhere(filters: TransactionFilters): {
  where: string;
  args: (string | number)[];
} {
  const clauses: string[] = [];
  const args: (string | number)[] = [];
  if (filters.q) {
    clauses.push("(id LIKE ? OR customer LIKE ? OR customer_name LIKE ?)");
    const like = `%${filters.q}%`;
    args.push(like, like, like);
  }
  if (filters.from) {
    clauses.push("created_at >= ?");
    args.push(filters.from);
  }
  if (filters.to) {
    // Inclusive end date: everything before the following midnight
    clauses.push("created_at < ?");
    args.push(`${filters.to}T23:59:59.999Z`);
  }
  return {
    where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    args,
  };
}

/** One page of transactions, newest first (uses idx_st_created_at). */
export async function getTransactionsPage(
  limit: number,
  offset: number,
  filters: TransactionFilters = {},
): Promise<Order[]> {
  await ensureSchema();
  const { where, args } = transactionWhere(filters);
  const result = await db.execute({
    sql: `SELECT ${ORDER_COLUMNS} FROM synced_transactions ${where}
          ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    args: [...args, limit, offset],
  });
  return result.rows.map(rowToOrder);
}

/** Total number of stored transactions matching the filters. */
export async function countTransactions(
  filters: TransactionFilters = {},
): Promise<number> {
  await ensureSchema();
  const { where, args } = transactionWhere(filters);
  const result = await db.execute({
    sql: `SELECT COUNT(*) AS count FROM synced_transactions ${where}`,
    args,
  });
  return Number(result.rows[0]?.count ?? 0);
}

/**
 * Dashboard aggregates computed in SQL, per currency — amounts in different
 * currencies are never added together.
 *
 * Row semantics (matching what PayPal's Transaction Search reports):
 *   gross    — positive COMPLETED + REFUNDED rows: everything that was
 *              successfully captured, including captures refunded later
 *   refunded — positive REFUNDED rows (Transaction Search flips a reversed
 *              capture's status to V). The reversal's own negative row is
 *              deliberately NOT counted — that would double-count the refund.
 *   fees     — PayPal fees kept: fee is stored signed (negative when
 *              deducted, positive when reversed), so -SUM(fee) is fees paid.
 *   net      — gross − refunded − fees.
 *
 * Known limitation: Transaction Search only flips the status on a full
 * reversal, so partial refunds are not reflected in `refunded`.
 */
export async function getTransactionAggregates(): Promise<{
  revenue: CurrencyBreakdown[];
  completedPayments: number;
}> {
  await ensureSchema();
  const result = await db.execute(
    `SELECT
       currency,
       COALESCE(SUM(CASE WHEN amount > 0 AND status IN ('COMPLETED','REFUNDED','PARTIALLY_REFUNDED') THEN amount END), 0) AS gross,
       COALESCE(SUM(CASE WHEN amount > 0 AND status = 'REFUNDED' THEN amount
                         WHEN amount > 0 AND status = 'PARTIALLY_REFUNDED' THEN refunded_amount END), 0) AS refunded,
       COALESCE(-SUM(fee), 0) AS fees,
       COUNT(CASE WHEN amount > 0 AND status = 'COMPLETED' THEN 1 END) AS completed
     FROM synced_transactions
     GROUP BY currency
     ORDER BY gross DESC`,
  );

  let completedPayments = 0;
  const revenue: CurrencyBreakdown[] = [];
  for (const row of result.rows) {
    const gross = Number(row.gross ?? 0);
    const refunded = Number(row.refunded ?? 0);
    const fees = Number(row.fees ?? 0);
    completedPayments += Number(row.completed ?? 0);
    revenue.push({
      currency: String(row.currency),
      gross,
      refunded,
      fees,
      net: gross - refunded - fees,
    });
  }
  return { revenue, completedPayments };
}

/**
 * Insert (or replace) a single transaction without wiping the table.
 * Used by the offline emulator so orders created via the developer's SDK
 * appear in Studio alongside the seeded sample data.
 */
export async function insertTransaction(order: Order): Promise<void> {
  await ensureSchema();
  await db.execute({
    sql: `INSERT OR REPLACE INTO synced_transactions
            (id, status, amount, currency, fee, paypal_order_id, refunded_amount, customer, customer_name, created_at, intent, raw)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      order.id,
      order.status,
      order.amount,
      order.currency,
      order.fee ?? null,
      order.paypalOrderId ?? null,
      order.refundedAmount ?? 0,
      order.customer,
      order.customerName ?? "",
      order.createdAt,
      order.intent,
      JSON.stringify(order),
    ],
  });
}

/** Look up a single transaction by id, or null if it doesn't exist. */
export async function getTransactionById(id: string): Promise<Order | null> {
  await ensureSchema();
  const result = await db.execute({
    sql: `SELECT ${ORDER_COLUMNS} FROM synced_transactions WHERE id = ? LIMIT 1`,
    args: [id],
  });
  const row = result.rows[0];
  return row ? rowToOrder(row) : null;
}

/** Update the status of a stored transaction (e.g. PENDING → COMPLETED). */
export async function setTransactionStatus(
  id: string,
  status: Order["status"],
): Promise<void> {
  await ensureSchema();
  await db.execute({
    sql: `UPDATE synced_transactions SET status = ? WHERE id = ?`,
    args: [status, id],
  });
}

/** Record a refund: the new running total and the resulting status. */
export async function setTransactionRefund(
  id: string,
  refundedAmount: number,
  status: Order["status"],
): Promise<void> {
  await ensureSchema();
  await db.execute({
    sql: `UPDATE synced_transactions SET refunded_amount = ?, status = ? WHERE id = ?`,
    args: [refundedAmount, status, id],
  });
}

// ─── Plans ────────────────────────────────────────────────────────────────────

export async function hasSyncedPlans(): Promise<boolean> {
  await ensureSchema();
  const result = await db.execute(
    `SELECT last_synced FROM sync_meta WHERE data_type = 'plans' LIMIT 1`,
  );
  return result.rows.length > 0 && result.rows[0].last_synced !== null;
}

export async function replacePlans(plans: BillingPlan[]): Promise<void> {
  await ensureSchema();
  // Atomic swap — see replaceTransactions.
  await db.batch(
    [
      `DELETE FROM synced_plans`,
      ...plans.map((p) => ({
        sql: `INSERT INTO synced_plans
                (id, name, description, price, currency,
                 interval_unit, interval_count, subscribers, status,
                 trial_price, trial_days, created_at, raw)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          p.id,
          p.name,
          p.description,
          p.price,
          p.currency,
          p.interval,
          p.intervalCount,
          p.subscribers,
          p.status,
          p.trial?.price ?? null,
          p.trial?.days ?? null,
          p.createdAt,
          JSON.stringify(p),
        ],
      })),
    ],
    "write",
  );
}

export async function getSyncedPlans(): Promise<BillingPlan[]> {
  await ensureSchema();
  const result = await db.execute(
    `SELECT id, name, description, price, currency, interval_unit,
            interval_count, subscribers, status, trial_price, trial_days,
            created_at
     FROM synced_plans ORDER BY created_at DESC`,
  );
  return result.rows.map(
    (row): BillingPlan => ({
      id: String(row.id),
      name: String(row.name),
      description: String(row.description),
      price: Number(row.price),
      currency: String(row.currency),
      interval: parseEnum(row.interval_unit, PLAN_INTERVALS, "MONTH"),
      intervalCount: Number(row.interval_count),
      subscribers: Number(row.subscribers),
      status: parseEnum(row.status, PLAN_STATUSES, "INACTIVE"),
      createdAt: String(row.created_at),
      ...(row.trial_days != null && {
        trial: {
          price: Number(row.trial_price ?? 0),
          days: Number(row.trial_days),
        },
      }),
    }),
  );
}

/** Insert a single plan (emulator plan-create endpoint). */
export async function insertPlan(plan: BillingPlan): Promise<void> {
  await ensureSchema();
  await db.execute({
    sql: `INSERT OR REPLACE INTO synced_plans
            (id, name, description, price, currency,
             interval_unit, interval_count, subscribers, status,
             trial_price, trial_days, created_at, raw)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      plan.id,
      plan.name,
      plan.description,
      plan.price,
      plan.currency,
      plan.interval,
      plan.intervalCount,
      plan.subscribers,
      plan.status,
      plan.trial?.price ?? null,
      plan.trial?.days ?? null,
      plan.createdAt,
      JSON.stringify(plan),
    ],
  });
}

/** Set a plan's price in place (backs the update-pricing-schemes endpoint). */
export async function setPlanPrice(id: string, price: number): Promise<void> {
  await ensureSchema();
  await db.execute({
    sql: `UPDATE synced_plans SET price = ? WHERE id = ?`,
    args: [price, id],
  });
}

// ─── Catalog products ─────────────────────────────────────────────────────────
//
// Parents of billing plans. Kept in their own table so the emulator can list
// them and validate that a plan-create references a product that exists.

export async function getSyncedProducts(): Promise<Product[]> {
  await ensureSchema();
  const result = await db.execute(
    `SELECT id, name, description, type, category, created_at
     FROM synced_products ORDER BY created_at DESC`,
  );
  return result.rows.map(
    (row): Product => ({
      id: String(row.id),
      name: String(row.name),
      description: String(row.description),
      type: String(row.type),
      category: String(row.category),
      createdAt: String(row.created_at),
    }),
  );
}

/** Look up a single product by id, or null. */
export async function getProductById(id: string): Promise<Product | null> {
  await ensureSchema();
  const result = await db.execute({
    sql: `SELECT id, name, description, type, category, created_at
          FROM synced_products WHERE id = ? LIMIT 1`,
    args: [id],
  });
  const row = result.rows[0];
  return row
    ? {
        id: String(row.id),
        name: String(row.name),
        description: String(row.description),
        type: String(row.type),
        category: String(row.category),
        createdAt: String(row.created_at),
      }
    : null;
}

/** Insert (or replace) a single product. */
export async function insertProduct(product: Product): Promise<void> {
  await ensureSchema();
  await db.execute({
    sql: `INSERT OR REPLACE INTO synced_products
            (id, name, description, type, category, created_at, raw)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [
      product.id,
      product.name,
      product.description,
      product.type,
      product.category,
      product.createdAt,
      JSON.stringify(product),
    ],
  });
}

// ─── Webhook endpoints ────────────────────────────────────────────────────────

export async function hasSyncedWebhookEndpoints(): Promise<boolean> {
  await ensureSchema();
  const result = await db.execute(
    `SELECT last_synced FROM sync_meta WHERE data_type = 'webhook_endpoints' LIMIT 1`,
  );
  return result.rows.length > 0 && result.rows[0].last_synced !== null;
}

export async function replaceWebhookEndpoints(
  endpoints: WebhookEndpoint[],
): Promise<void> {
  await ensureSchema();
  // Atomic swap — see replaceTransactions.
  await db.batch(
    [
      `DELETE FROM synced_webhook_endpoints`,
      ...endpoints.map((e) => ({
        sql: `INSERT INTO synced_webhook_endpoints (id, url, events, created_at, raw)
              VALUES (?, ?, ?, ?, ?)`,
        args: [
          e.id,
          e.url,
          JSON.stringify(e.events),
          e.createdAt,
          JSON.stringify(e),
        ],
      })),
    ],
    "write",
  );
}

export async function getSyncedWebhookEndpoints(): Promise<WebhookEndpoint[]> {
  await ensureSchema();
  const result = await db.execute(
    `SELECT id, url, events, created_at
     FROM synced_webhook_endpoints ORDER BY created_at DESC`,
  );
  return result.rows.map(
    (row): WebhookEndpoint => ({
      id: String(row.id),
      url: String(row.url),
      events: JSON.parse(String(row.events)) as string[],
      createdAt: String(row.created_at),
    }),
  );
}

/** Insert a single endpoint (created from Studio or via the emulator). */
export async function insertWebhookEndpoint(
  endpoint: WebhookEndpoint,
): Promise<void> {
  await ensureSchema();
  await db.execute({
    sql: `INSERT OR REPLACE INTO synced_webhook_endpoints (id, url, events, created_at, raw)
          VALUES (?, ?, ?, ?, ?)`,
    args: [
      endpoint.id,
      endpoint.url,
      JSON.stringify(endpoint.events),
      endpoint.createdAt,
      JSON.stringify(endpoint),
    ],
  });
}

/** Remove a single endpoint from the local cache (after deleting it in PayPal). */
export async function removeWebhookEndpoint(id: string): Promise<void> {
  await ensureSchema();
  await db.execute({
    sql: `DELETE FROM synced_webhook_endpoints WHERE id = ?`,
    args: [id],
  });
}

// ─── Subscribers ─────────────────────────────────────────────────────────────
//
// Populated in real time from BILLING.SUBSCRIPTION.* webhook events.
// PayPal has no list-all-subscribers API so this table is the only source.

const SUBSCRIBER_COLUMNS =
  "id, plan_id, plan_name, email, status, next_billing_date, amount, currency, trial_ends_at, created_at";

function rowToSubscriber(row: Row): Subscriber {
  return {
    id: String(row.id),
    planId: String(row.plan_id),
    planName: String(row.plan_name),
    email: String(row.email),
    status: parseEnum(row.status, SUBSCRIBER_STATUSES, "PENDING"),
    nextBillingDate: String(row.next_billing_date),
    amount: Number(row.amount),
    currency: String(row.currency),
    trialEndsAt: row.trial_ends_at ? String(row.trial_ends_at) : undefined,
    createdAt: String(row.created_at),
  };
}

/** All subscribers newest-first, optionally capped (LIMIT in SQL). */
export async function getSubscribers(limit?: number): Promise<Subscriber[]> {
  await ensureSchema();
  const result = limit
    ? await db.execute({
        sql: `SELECT ${SUBSCRIBER_COLUMNS} FROM subscribers
              ORDER BY created_at DESC LIMIT ?`,
        args: [limit],
      })
    : await db.execute(
        `SELECT ${SUBSCRIBER_COLUMNS} FROM subscribers ORDER BY created_at DESC`,
      );
  return result.rows.map(rowToSubscriber);
}

/** One customer's subscriptions, newest first (uses idx_sub_email). */
export async function getSubscribersByEmail(
  email: string,
): Promise<Subscriber[]> {
  await ensureSchema();
  const result = await db.execute({
    sql: `SELECT ${SUBSCRIBER_COLUMNS} FROM subscribers
          WHERE email = ? ORDER BY created_at DESC`,
    args: [email],
  });
  return result.rows.map(rowToSubscriber);
}

/** Look up a single subscriber by subscription id, or null. */
export async function getSubscriberById(
  id: string,
): Promise<Subscriber | null> {
  await ensureSchema();
  const result = await db.execute({
    sql: `SELECT ${SUBSCRIBER_COLUMNS}
          FROM subscribers WHERE id = ? LIMIT 1`,
    args: [id],
  });
  const row = result.rows[0];
  return row ? rowToSubscriber(row) : null;
}

export async function hasSubscribers(): Promise<boolean> {
  await ensureSchema();
  const result = await db.execute(`SELECT 1 FROM subscribers LIMIT 1`);
  return result.rows.length > 0;
}

/** Number of subscribers currently in ACTIVE status. */
export async function countActiveSubscribers(): Promise<number> {
  await ensureSchema();
  const result = await db.execute(
    `SELECT COUNT(*) AS count FROM subscribers WHERE status = 'ACTIVE'`,
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** Insert or update a subscriber record from a webhook event. */
export async function upsertSubscriber(sub: Subscriber): Promise<void> {
  await ensureSchema();
  await db.execute({
    sql: `INSERT OR REPLACE INTO subscribers
            (id, plan_id, plan_name, email, status, next_billing_date,
             amount, currency, trial_ends_at, created_at, raw)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      sub.id,
      sub.planId,
      sub.planName,
      sub.email,
      sub.status,
      sub.nextBillingDate,
      sub.amount,
      sub.currency,
      sub.trialEndsAt ?? null,
      sub.createdAt,
      JSON.stringify(sub),
    ],
  });
}

/** Set or clear a subscriber's trial window. */
export async function setSubscriberTrialEnd(
  id: string,
  trialEndsAt: string | null,
): Promise<void> {
  await ensureSchema();
  await db.execute({
    sql: `UPDATE subscribers SET trial_ends_at = ? WHERE id = ?`,
    args: [trialEndsAt, id],
  });
}

/** Apply a plan change (revise) to an existing subscriber. */
export async function updateSubscriberPlan(
  id: string,
  plan: { planId: string; planName: string; amount: number; currency: string },
): Promise<void> {
  await ensureSchema();
  await db.execute({
    sql: `UPDATE subscribers
          SET plan_id = ?, plan_name = ?, amount = ?, currency = ?
          WHERE id = ?`,
    args: [plan.planId, plan.planName, plan.amount, plan.currency, id],
  });
}

/** Update the status (and optionally next billing date) of an existing subscriber. */
export async function updateSubscriberStatus(
  id: string,
  status: Subscriber["status"],
  nextBillingDate?: string,
): Promise<void> {
  await ensureSchema();
  if (nextBillingDate) {
    await db.execute({
      sql: `UPDATE subscribers SET status = ?, next_billing_date = ? WHERE id = ?`,
      args: [status, nextBillingDate, id],
    });
  } else {
    await db.execute({
      sql: `UPDATE subscribers SET status = ? WHERE id = ?`,
      args: [status, id],
    });
  }
}

export async function clearSubscribers(): Promise<void> {
  await ensureSchema();
  await db.execute(`DELETE FROM subscribers`);
}

// ─── Customers (SQL-side join of transactions + subscribers) ─────────────────
//
// A "customer" is an email that appears on a transaction or a subscription.
// The join, pagination, and per-currency spend all happen in SQL (backed by
// idx_st_customer / idx_sub_email) so the Customers page never loads whole
// tables into memory.

export interface CustomerSummary {
  email: string;
  orderCount: number;
  completedOrderCount: number;
  activePlanNames: string[];
  /** COMPLETED order totals per currency, largest first. */
  spend: CurrencyTotal[];
  firstSeen: string;
  lastActive: string;
}

const CUSTOMER_EMAILS_CTE = `
  WITH people AS (
    SELECT customer AS email, created_at FROM synced_transactions WHERE customer <> ''
    UNION ALL
    SELECT email, created_at FROM subscribers WHERE email <> ''
  )`;

export async function countCustomers(): Promise<number> {
  await ensureSchema();
  const result = await db.execute(
    `${CUSTOMER_EMAILS_CTE} SELECT COUNT(DISTINCT email) AS count FROM people`,
  );
  return Number(result.rows[0]?.count ?? 0);
}

export async function getCustomerSummariesPage(
  limit: number,
  offset: number,
): Promise<CustomerSummary[]> {
  await ensureSchema();

  const pageResult = await db.execute({
    sql: `${CUSTOMER_EMAILS_CTE}
      SELECT email, MIN(created_at) AS first_seen, MAX(created_at) AS last_active
      FROM people GROUP BY email
      ORDER BY first_seen DESC
      LIMIT ? OFFSET ?`,
    args: [limit, offset],
  });

  const summaries = new Map<string, CustomerSummary>();
  for (const row of pageResult.rows) {
    summaries.set(String(row.email), {
      email: String(row.email),
      orderCount: 0,
      completedOrderCount: 0,
      activePlanNames: [],
      spend: [],
      firstSeen: String(row.first_seen),
      lastActive: String(row.last_active),
    });
  }
  if (summaries.size === 0) return [];

  const emails = Array.from(summaries.keys());
  const placeholders = emails.map(() => "?").join(", ");

  const [txResult, subResult] = await Promise.all([
    db.execute({
      sql: `SELECT customer, currency,
              COUNT(*) AS orders,
              COUNT(CASE WHEN amount > 0 AND status = 'COMPLETED' THEN 1 END) AS completed,
              COALESCE(SUM(CASE WHEN amount > 0 AND status = 'COMPLETED' THEN amount
                                WHEN amount > 0 AND status = 'PARTIALLY_REFUNDED' THEN amount - refunded_amount END), 0) AS spend
            FROM synced_transactions
            WHERE customer IN (${placeholders})
            GROUP BY customer, currency`,
      args: emails,
    }),
    db.execute({
      sql: `SELECT email, plan_name, status FROM subscribers
            WHERE email IN (${placeholders})`,
      args: emails,
    }),
  ]);

  for (const row of txResult.rows) {
    const summary = summaries.get(String(row.customer));
    if (!summary) continue;
    summary.orderCount += Number(row.orders ?? 0);
    summary.completedOrderCount += Number(row.completed ?? 0);
    const spend = Number(row.spend ?? 0);
    if (spend > 0) {
      summary.spend.push({ currency: String(row.currency), total: spend });
    }
  }
  for (const row of subResult.rows) {
    const summary = summaries.get(String(row.email));
    if (!summary) continue;
    if (String(row.status) === "ACTIVE") {
      summary.activePlanNames.push(String(row.plan_name));
    }
  }
  for (const summary of summaries.values()) {
    summary.spend.sort((a, b) => b.total - a.total);
  }

  return Array.from(summaries.values());
}

/** All of one customer's transactions and subscriptions, newest first. */
export async function getCustomerRecords(email: string): Promise<{
  orders: Order[];
  subscribers: Subscriber[];
}> {
  await ensureSchema();
  const [txResult, subscribers] = await Promise.all([
    db.execute({
      sql: `SELECT ${ORDER_COLUMNS} FROM synced_transactions
            WHERE customer = ? ORDER BY created_at DESC`,
      args: [email],
    }),
    getSubscribersByEmail(email),
  ]);
  return { orders: txResult.rows.map(rowToOrder), subscribers };
}

// ─── Sync run history ─────────────────────────────────────────────────────────

export interface SyncRun {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  success: boolean;
  error: string | null;
  counts: Partial<Record<SyncDataType, number>>;
  kind: "sync" | "mock_load";
}

export async function addSyncRun(run: SyncRun): Promise<void> {
  await ensureSchema();
  await db.execute({
    sql: `INSERT OR REPLACE INTO sync_runs
            (id, started_at, finished_at, success, error, counts, kind)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [
      run.id,
      run.startedAt,
      run.finishedAt,
      run.success ? 1 : 0,
      run.error,
      JSON.stringify(run.counts),
      run.kind,
    ],
  });
}

export async function getSyncRuns(limit = 50): Promise<SyncRun[]> {
  await ensureSchema();
  const result = await db.execute({
    sql: `SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT ?`,
    args: [limit],
  });
  return result.rows.map(
    (row): SyncRun => ({
      id: String(row.id),
      startedAt: String(row.started_at),
      finishedAt: row.finished_at ? String(row.finished_at) : null,
      success: Number(row.success) === 1,
      error: row.error ? String(row.error) : null,
      counts: JSON.parse(String(row.counts)) as Partial<
        Record<SyncDataType, number>
      >,
      kind: parseEnum(row.kind, ["sync", "mock_load"] as const, "sync"),
    }),
  );
}

// ─── Clear all ────────────────────────────────────────────────────────────────

/**
 * Wipe all synced PayPal data, subscribers, and sync timestamps.
 * Pages automatically return to mock data after this.
 * Does NOT touch webhook_events, sync_runs, or studio_config.
 */
export async function clearAllSyncedData(): Promise<void> {
  await ensureSchema();
  await db.batch(
    [
      `DELETE FROM synced_transactions`,
      `DELETE FROM synced_plans`,
      `DELETE FROM synced_products`,
      `DELETE FROM synced_webhook_endpoints`,
      `DELETE FROM subscribers`,
      `DELETE FROM sync_meta`,
    ],
    "write",
  );
}

/**
 * Factory reset — one transaction wiping every table Studio owns, returning
 * .studio/events.db to its first-boot state: synced data, subscribers, sync
 * timestamps, received webhook events, sync history, and saved settings
 * (data source flag, sync window). Backs the Settings "Reset all data"
 * button, whose confirm promises to delete everything.
 *
 * After a reset, offline mode self-heals by reseeding the sample dataset on
 * the next page load; with credentials set, Studio returns to the
 * never-synced state.
 */
export async function resetAllStudioData(): Promise<void> {
  await ensureSchema();
  await db.batch(
    [
      `DELETE FROM synced_transactions`,
      `DELETE FROM synced_plans`,
      `DELETE FROM synced_products`,
      `DELETE FROM synced_webhook_endpoints`,
      `DELETE FROM subscribers`,
      `DELETE FROM sync_meta`,
      `DELETE FROM webhook_events`,
      `DELETE FROM sync_runs`,
      `DELETE FROM disputes`,
      `DELETE FROM api_logs`,
      `DELETE FROM studio_config`,
    ],
    "write",
  );
}
