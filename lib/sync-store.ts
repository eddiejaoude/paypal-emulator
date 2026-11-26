/**
 * Sync store — SQLite-backed storage for PayPal-synced data and sync metadata,
 * against the CURRENT environment's database file (see lib/db.ts's getDb()).
 *
 * Pattern:
 *   - lib/paypal.ts checks these tables first, falls back to mock if empty
 *   - Sync Server Actions call replace* functions to populate
 *   - each environment (offline / sandbox) has its own file, so switching
 *     modes swaps files instead of wiping shared state
 */

import "server-only";

import { randomUUID } from "node:crypto";
import type { InStatement, Row } from "@libsql/client";
import {
  backupEnvDb,
  currentDbEnv,
  getDb,
  getDbForEnv,
  OFFLINE_SEED_DECLINED_KEY,
  removeOrphanedEnvDbs,
  WEBHOOK_CERT_FETCHED_KEY,
} from "./db";
import { RESET_TABLES, type ResetSeed } from "./data-reset";
import type { DbEnv } from "./state-store";
import { roundMinorUnits, type Money } from "./money";
import { parseEnum, parseJson } from "./row-parse";
import { LIKE_ESCAPE, likeContains } from "./sql-like";
import { orderRowKey, toUtcIso } from "./payment-key";
import { resourceRefKey } from "./request-correlation";
import type { PaymentRecordRef } from "./request-correlation";
import { parseSubscriptionStatus } from "./subscription-status";
import { parseTransactionFilters } from "./transaction-filters";
import type { TransactionSearchFilters } from "./transaction-filters";
import {
  isOrder,
  isPaymentTransaction,
  orderIntent,
  LEDGER_PAYMENT_SOURCES,
  PAYMENT_SOURCES,
  OBSERVED_PAYMENT_SOURCES,
  PAYMENT_SOURCE_RANK,
} from "@/types";
import type {
  Order,
  PaymentRecord,
  PaymentStatus,
  PaymentSource,
  PaymentTransaction,
  BillingPlan,
  Product,
  WebhookEndpoint,
  Subscriber,
  SubscriptionOverrides,
  CurrencyBreakdown,
  CurrencyTotal,
  CustomerSpend,
  CustomerTotals,
  StoredPayment,
} from "@/types";

// ─── Types ────────────────────────────────────────────────────────────────────

// The tuple lives in a zero-dependency leaf the MCP registry can also import
// (lib/sync-data-types); imported here for internal use and re-exported so
// `import { SyncDataType } from "@/lib/sync-store"` keeps working everywhere.
import { SYNC_DATA_TYPES, SYNC_TRIGGERS } from "@/lib/sync-data-types";
import type { SyncDataType, SyncTrigger } from "@/lib/sync-data-types";
export { SYNC_DATA_TYPES };
export type { SyncDataType };

export interface SyncMeta {
  dataType: SyncDataType;
  lastSynced: string | null;
  recordCount: number;
}

// ─── Money ───────────────────────────────────────────────────────────────────
//
// Amounts are stored as REAL, so the Overview, the customer profiles and the
// MCP tools would otherwise report float sums verbatim. Every aggregate is
// rounded to the currency's minor units: in SQL where it is summed, and again
// here, through roundMinorUnits (lib/money.ts), where sums are combined.

/**
 * Every status a stored payment can carry, in the order the Payments page
 * offers them as filter chips. Exported for the page, which drops a `?status=`
 * outside this list rather than querying for a status no row can hold.
 */
export const PAYMENT_STATUSES: readonly PaymentStatus[] = [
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

/**
 * The Orders v2 statuses a reporting row cannot hold. rowToPayment shows a
 * reporting row stored with one as PENDING, so the status filter and the
 * chips read them the same way.
 */
const ORDER_ONLY_STATUSES: readonly PaymentStatus[] = [
  "APPROVED",
  "AUTHORIZED",
  "VOIDED",
];

/** The statuses a reporting row can hold: every status but the order-only. */
const REPORTING_STATUSES = PAYMENT_STATUSES.filter(
  (st) => !ORDER_ONLY_STATUSES.includes(st),
) as PaymentTransaction["status"][];

/**
 * The status the Status column's badge shows for a stored row: what
 * rowToPayment parses it to. A status outside {@link PAYMENT_STATUSES}, and
 * an order-only status on a reporting row, both read PENDING.
 */
function shownStatus(status: string, kind: string): PaymentStatus {
  const known = PAYMENT_STATUSES.find((st) => st === status);
  if (!known) return "PENDING";
  return kind !== "order" && ORDER_ONLY_STATUSES.includes(known)
    ? "PENDING"
    : known;
}

const ORDER_INTENTS: readonly Order["intent"][] = ["CAPTURE", "AUTHORIZE"];
const PLAN_STATUSES: readonly BillingPlan["status"][] = ["ACTIVE", "INACTIVE"];
const PLAN_INTERVALS: readonly BillingPlan["interval"][] = [
  "MONTH",
  "YEAR",
  "WEEK",
  "DAY",
];

// ─── Sync metadata ────────────────────────────────────────────────────────────

/** Returns sync status for all four data types, including never-synced ones. */
export async function getAllSyncMeta(): Promise<SyncMeta[]> {
  const db = await getDb();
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
  return SYNC_DATA_TYPES.map(
    (t) => map.get(t) ?? { dataType: t, lastSynced: null, recordCount: 0 },
  );
}

/**
 * Upsert a sync record for a data type, stamping the current time.
 *
 * The stamp means "PayPal Emulator asked PayPal at this instant and stored its whole
 * answer", whatever that answer held. A type PayPal answered with ZERO rows
 * is stamped exactly like one that returned fifty: an account with no plans
 * has fresh plan data, it just has none (#334). The header chip reads
 * nothing else — computeGlobalStatus in lib/sync-status.ts ages each type by
 * `last_synced` alone and never looks at `record_count` — so a zero-row
 * answer is green for as long as any other answer would be. Leaving it
 * unstamped instead would hold the chip red for an empty account forever,
 * and make every returning tab re-sync a type that has nothing to fetch.
 */
export async function setSyncMeta(
  dataType: SyncDataType,
  recordCount: number,
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `INSERT OR REPLACE INTO sync_meta (data_type, last_synced, record_count)
          VALUES (?, ?, ?)`,
    args: [dataType, nowIso(), recordCount],
  });
}

/** Returns true if at least one sync has ever been completed. */
export async function hasSynced(): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT 1 FROM sync_meta WHERE last_synced IS NOT NULL LIMIT 1`,
  );
  return result.rows.length > 0;
}

/** Wipe all sync timestamps — pages return to mock data. */
export async function clearSyncMeta(): Promise<void> {
  const db = await getDb();
  await db.execute(`DELETE FROM sync_meta`);
}

// ─── Config, data source & tunnel state (shared, not per-environment) ────────
//
// These moved OUT of the database into the shared state file (lib/state-store):
// the data source decides which DB file to open, so it can't live inside one;
// and settings like the sync window are shared across all environments. Re-
// exported here so existing importers keep their `@/lib/sync-store` path.

export {
  getConfig,
  setConfig,
  getDataSource,
  setDataSource,
  getOwnedTunnelWebhooks,
  addOwnedTunnelWebhook,
  removeOwnedTunnelWebhook,
  type DataSource,
} from "./state-store";

// …and imported for this module's own use: the transaction filters below are
// stored through the same two functions.
import { getConfig, setConfig } from "./state-store";
import { nowIso } from "@/lib/now";

/**
 * The state-store keys the three PayPal-side Transaction Search filters
 * persist under. Shared, like the sync window: they describe what to ask
 * PayPal for, not what any one environment's database holds.
 */
const TRANSACTION_FILTER_KEYS = {
  status: "sync_txn_status",
  type: "sync_txn_type",
  currency: "sync_txn_currency",
} as const;

/**
 * The filters the next transaction sync will send, normalised through the
 * same parser the form uses (lib/transaction-filters.ts): a value stored
 * before a rule tightened is dropped here rather than forwarded to PayPal to
 * be answered with a 400.
 */
export async function getTransactionFilters(): Promise<TransactionSearchFilters> {
  const [status, type, currency] = await Promise.all([
    getConfig(TRANSACTION_FILTER_KEYS.status, ""),
    getConfig(TRANSACTION_FILTER_KEYS.type, ""),
    getConfig(TRANSACTION_FILTER_KEYS.currency, ""),
  ]);
  return parseTransactionFilters({ status, type, currency });
}

/**
 * Persist the transaction filters. Normalised on the way in as well as on the
 * way out, and an unset filter is stored as the empty string rather than
 * deleted — `getConfig` has no delete, and "" is what "unfiltered" reads as.
 */
export async function setTransactionFilters(
  filters: TransactionSearchFilters,
): Promise<TransactionSearchFilters> {
  const clean = parseTransactionFilters(filters);
  await Promise.all([
    setConfig(TRANSACTION_FILTER_KEYS.status, clean.status ?? ""),
    setConfig(TRANSACTION_FILTER_KEYS.type, clean.type ?? ""),
    setConfig(TRANSACTION_FILTER_KEYS.currency, clean.currency ?? ""),
  ]);
  return clean;
}

// ─── Payments (Orders v2 orders + Transaction Search rows) ───────────────────
//
// One table holds both models; `kind` says which (see types/index.ts). Reads
// return the discriminated union, so nothing downstream can read an `intent`
// off a reporting row.

export async function hasSyncedTransactions(): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT last_synced FROM sync_meta WHERE data_type = 'transactions' LIMIT 1`,
  );
  const [row] = result.rows;
  return row !== undefined && row.last_synced !== null;
}

/**
 * The columns an upsert of a payment row refreshes from the incoming record,
 * in the order paymentInsert binds them. One list, so the SET clause and the
 * "would this change anything" test cannot drift apart. `source` has its own
 * rule (nextPaymentSourceSql) and `first_seen_at` is written once, so
 * neither is here.
 */
const PAYMENT_REFRESHED_COLUMNS = [
  "transaction_id",
  "kind",
  "event_code",
  "status",
  "amount",
  "currency",
  "fee",
  "paypal_reference_id",
  "paypal_reference_id_type",
  "refunded_amount",
  "customer",
  "customer_name",
  "created_at",
  "updated_at",
  "intent",
  "raw",
] as const;

/** paymentInsert's target and column list, built once. */
const PAYMENT_INSERT_SQL = `INSERT INTO synced_transactions
            (row_key, ${PAYMENT_REFRESHED_COLUMNS.join(", ")}, source,
             first_seen_at)`;

/** One `?` per PAYMENT_REFRESHED_COLUMNS entry, built once. */
const PAYMENT_REFRESHED_PLACEHOLDERS = PAYMENT_REFRESHED_COLUMNS.map(
  () => "?",
).join(", ");

/** `transaction_id = excluded.transaction_id, …`, built once. */
const PAYMENT_REFRESH_SET_SQL = PAYMENT_REFRESHED_COLUMNS.map(
  (column) => `${column} = excluded.${column}`,
).join(",\n            ");

/** True when the incoming record differs in any refreshed column. */
const PAYMENT_REFRESH_DIFFERS_SQL = PAYMENT_REFRESHED_COLUMNS.map(
  (column) => `synced_transactions.${column} IS NOT excluded.${column}`,
).join("\n             OR ");

/**
 * The column list + values for one payment row, shared by all three writers:
 * insertPayment, replacePayments and insertWebhookObservation.
 *
 * Rows are keyed by `row_key` — PayPal Emulator's key, never PayPal's transaction_id.
 * A reporting row's key is the one lib/payment-key.ts derives, so two rows
 * sharing a transaction_id are stored side by side instead of one overwriting
 * the other. That key is built from immutable reporting fields only, which is
 * what lets a row's status advance without moving it: a re-sync rewrites the
 * same row_key and updates the row in place.
 *
 * Upserting is deliberate for every writer: insertPayment and
 * insertWebhookObservation upsert by design, and inside replacePayments a
 * repeated row_key keeps the last copy instead of aborting the whole sync on
 * the UNIQUE constraint. withRowKeys() has already reconciled a response
 * before it gets here — exact repeats dropped, rows that still share an
 * identity numbered apart — so a repeat at this level means the caller
 * handed us the same row twice.
 *
 * `first_seen_at` is the row's INGEST time and is written once: the conflict
 * clause leaves it alone, so a re-sync that advances a payment's status does
 * not re-announce it as new activity. A NEW row takes it from the stored row
 * `inheritFirstSeenFrom` names when there is one (the observation a
 * reporting row supersedes, see replacePayments), else `firstSeenAt`. The
 * lookup is a subquery in the statement rather than a read before it, so it
 * sees the table the write sees.
 *
 * `source` is passed in rather than read off the record, because provenance
 * is a fact about how the row reached PayPal Emulator, not a field of the PayPal
 * object. Keeping it out of `PaymentRecord` is what stops a caller from
 * constructing a payment that claims a provenance it does not have.
 *
 * On a conflict the provenance only moves UP PAYMENT_SOURCE_RANK
 * (types/index.ts): a proxied answer for an order a capture event already
 * confirmed updates the row's fields and leaves it `webhook`. The rule lives
 * in the statement rather than at the call sites so no writer can downgrade
 * a row by forgetting to check (#334). The one exception is a row whose
 * provenance the caller OWNS (replacePayments): that row is the caller's to
 * replace, so it takes `source` whatever its rank.
 *
 * The update only runs when it would change something, which makes the
 * statement's `rowsAffected` the answer to "did this row read differently
 * afterwards": 1 for an insert or a real rewrite, 0 for a no-op. Every
 * stored column is compared, not just `raw`, because the in-place setters
 * below (setPaymentStatus and friends) move a column without touching `raw`,
 * and a reseed has to put those back.
 *
 * `unlessOrderReported` (insertWebhookObservation's only option) makes the
 * write conditional on the ledger not already reporting that order: no
 * `reporting` row names it through `paypal_reference_id` with type `ODR`.
 * The test is a NOT EXISTS in the statement (one idx_st_reference lookup),
 * not a read before it, so a sync that commits between the caller's reads
 * and this write is still seen (#1159). When it holds, the row is neither
 * inserted nor updated, so `rowsAffected` is 0 whatever the stored row
 * holds; insertWebhookObservation's caller acts on that count alone.
 */
function paymentInsert(
  payment: PaymentRecord,
  source: PaymentSource,
  {
    firstSeenAt = nowIso(),
    inheritFirstSeenFrom = null,
    owned = [],
    unlessOrderReported = null,
  }: {
    firstSeenAt?: string;
    inheritFirstSeenFrom?: string | null;
    owned?: readonly PaymentSource[];
    unlessOrderReported?: string | null;
  } = {},
): {
  sql: string;
  args: (string | number | null)[];
} {
  const transaction = isPaymentTransaction(payment) ? payment : null;
  const nextSource = nextPaymentSourceSql(owned);
  const firstSeen =
    inheritFirstSeenFrom === null
      ? { sql: "?", args: [firstSeenAt] }
      : {
          sql: `COALESCE((SELECT first_seen_at FROM synced_transactions
                           WHERE row_key = ?), ?)`,
          args: [inheritFirstSeenFrom, firstSeenAt],
        };
  const values = `?, ${PAYMENT_REFRESHED_PLACEHOLDERS}, ?, ${firstSeen.sql}`;
  // INSERT ... SELECT rather than VALUES when guarded, so the row exists
  // only if the WHERE holds. The WHERE also settles SQLite's parsing
  // ambiguity between a SELECT's join and an upsert's ON CONFLICT.
  const rowSource =
    unlessOrderReported === null
      ? { sql: `VALUES (${values})`, args: [] }
      : {
          sql: `SELECT ${values}
          WHERE NOT EXISTS (SELECT 1 FROM synced_transactions
                             WHERE paypal_reference_id = ?
                               AND paypal_reference_id_type = 'ODR'
                               AND source = 'reporting')`,
          args: [unlessOrderReported],
        };
  return {
    sql: `${PAYMENT_INSERT_SQL}
          ${rowSource.sql}
          ON CONFLICT(row_key) DO UPDATE SET
            ${PAYMENT_REFRESH_SET_SQL},
            source = ${nextSource}
          WHERE ${PAYMENT_REFRESH_DIFFERS_SQL}
             OR synced_transactions.source IS NOT ${nextSource}`,
    // In PAYMENT_REFRESHED_COLUMNS order, between the key and the source.
    args: [
      // An order's row key is its Orders v2 id; a reporting row's was minted
      // by withRowKey() at the mapping boundary and travels in `id`.
      paymentRowKey(payment),
      // PayPal's own id, preserved for search and display. An order has none.
      transaction?.transactionId ?? null,
      payment.kind,
      transaction?.eventCode ?? null,
      payment.status,
      payment.amount,
      payment.currency,
      payment.fee ?? null,
      transaction?.paypalReferenceId ?? null,
      transaction?.paypalReferenceType ?? null,
      payment.refundedAmount ?? 0,
      payment.customer,
      payment.customerName ?? "",
      // UTC ISO 8601 with milliseconds, normalised HERE for every caller.
      // Reads ORDER BY, MIN/MAX and date-filter this column as TEXT, so a
      // local-offset timestamp would sort by its wall clock rather than its
      // instant, and an order's `create_time` as PayPal sends it
      // (`…:37Z`) sorts after a reporting row at `…:37.500Z` (#862).
      // `raw` below keeps the value as it arrived.
      toUtcIso(payment.createdAt),
      transaction?.updatedAt ?? null,
      // NULL for reporting rows — Transaction Search reports no intent.
      orderIntent(payment) ?? null,
      JSON.stringify(payment),
      source,
      ...firstSeen.args,
      ...rowSource.args,
    ],
  };
}

/**
 * The provenance a conflicting payment upsert leaves on the row, as SQL: the
 * incoming `source` when the stored one is `owned` or ranks no higher,
 * otherwise the stored one (see paymentInsert).
 */
function nextPaymentSourceSql(owned: readonly PaymentSource[]): string {
  // Filtered through the checked-in tuple so only its literals reach the SQL.
  const replaced = PAYMENT_SOURCES.filter((source) => owned.includes(source));
  const ownedRule =
    replaced.length === 0
      ? ""
      : `WHEN ${sourceInSql(replaced, "synced_transactions.source")} THEN excluded.source `;
  return `(CASE ${ownedRule}WHEN ${sourceRankSql("excluded.source")} >= ${sourceRankSql("synced_transactions.source")}
            THEN excluded.source
            ELSE synced_transactions.source
          END)`;
}

/** PayPal Emulator's key for a payment row — see paymentInsert. */
function paymentRowKey(payment: PaymentRecord): string {
  return isOrder(payment) ? orderRowKey(payment.id) : payment.id;
}

/**
 * Replace the rows this writer OWNS with `payments`, reporting how many
 * stored rows the replacement DROPPED.
 *
 * `owned` is the provenance this call is allowed to delete, and it is what
 * makes one function serve two callers that mean different things:
 *
 *   the sync   `("reporting", ["reporting"])`  replaces PayPal's published
 *              rows and leaves everything else alone. An unscoped delete is
 *              how a payment the developer had just made vanished from the
 *              page for the up to three hours Transaction Search takes to
 *              publish it (#324).
 *   the reseed `("emulator", PAYMENT_SOURCES)` genuinely means everything:
 *              "Reload samples" promises a clean slate, and an order the
 *              developer created is part of what it clears.
 *
 * Neither is optional, and defaulting them to the sync's pair was a trap:
 * the source is written onto every row, so a call that left it out stamped
 * an emulator order as `reporting` and the next sync, owning exactly that
 * provenance, deleted it.
 *
 * The reseed's clear lives HERE rather than in a separate call before it,
 * because the rows it keeps are upserted rather than deleted and written
 * again, which is what carries `first_seen_at` forward: clearing the table
 * first loses it, and every sample row is then stamped as ingested now,
 * which the Activity badge reports as two dozen new items on every reseed.
 * Inside the batch it is also one transaction, so no reader ever sees the
 * table empty.
 *
 * An observed row IS removed when its replacement arrives: a reporting row
 * whose reference pair names an order ('ODR') supersedes the observation of
 * that order, and inherits its `first_seen_at` so the payment is not
 * re-announced as new activity hours after the developer first saw it.
 *
 * `removed` counts owned row keys that were stored and are not in
 * `payments`, which is the number nobody could see before: narrowing the
 * sync window from 30 days to 7 discards three weeks of rows, and the run
 * reported only what it had written. A superseded observation is not
 * "removed" in that sense: it was replaced by a better record of the same
 * payment, so counting it would report a loss that did not happen.
 *
 * `changed` is the other number a caller needs, and a different one: how
 * many rows now read differently from before the call — written new,
 * rewritten with different content or provenance, removed, or superseded.
 * A sync whose answer matched what was stored reports 0, which is what lets
 * it stay silent instead of re-rendering every open tab (#334).
 *
 * Every decision is made by the statements themselves, inside the one write
 * transaction, and the counts are their `rowsAffected` (#873). This used to
 * read every stored row, `raw` JSON included, into memory first, outside the
 * transaction: it cost a full copy of the table on every sync, and a capture
 * webhook that wrote its observation between that read and the write was
 * missed by the supersede, so the payment was listed twice until the next
 * sync. Not an interactive `db.transaction()`: lib/db.ts pins the client to
 * one connection, and @libsql/client 0.18 rejects every other query with
 * TRANSACTION_ACTIVE while a transaction holds it, so each page render
 * during a sync would fail. A batch runs start to finish without yielding.
 */
export async function replacePayments(
  payments: PaymentRecord[],
  source: PaymentSource,
  owned: readonly PaymentSource[],
): Promise<{ removed: number; changed: number }> {
  const db = await getDb();
  // Bound as ONE JSON parameter and read back through json_each, so a sync
  // of any size stays far below SQLite's bound-variable limit.
  const incomingKeys = JSON.stringify(payments.map(paymentRowKey));

  // The order a reporting row is the published record OF, or null. PayPal
  // states the reference id means nothing without its type, so only 'ODR'
  // is read as an order id (lib/paypal-api.ts).
  const referencedOrderKey = (payment: PaymentRecord): string | null => {
    if (!isPaymentTransaction(payment)) return null;
    if (payment.paypalReferenceType !== "ODR") return null;
    if (!payment.paypalReferenceId) return null;
    return orderRowKey(payment.paypalReferenceId);
  };

  const supersededOrderKeys = JSON.stringify([
    ...new Set(
      payments.flatMap((payment) => referencedOrderKey(payment) ?? []),
    ),
  ]);
  const ownedSql = owned.map(() => "?").join(", ");

  // Order matters: the upserts run first so a new reporting row can still
  // read the ingest time off the observation it supersedes (the
  // observation's ingest time belongs to the payment, not to the row that
  // happened to carry it), and the deletes after it touch no incoming key.
  const now = nowIso();
  const results = await db.batch(
    [
      ...payments.map((payment) =>
        paymentInsert(payment, source, {
          firstSeenAt: now,
          inheritFirstSeenFrom: referencedOrderKey(payment),
          owned,
        }),
      ),
      // Only an observation is superseded. An emulator row is the offline
      // ledger, not a guess waiting to be confirmed, and no reporting row
      // can name one anyway: the two never share a database file. An owned
      // row is the caller's to keep or remove, so it is counted below.
      {
        sql: `DELETE FROM synced_transactions
               WHERE row_key IN (SELECT value FROM json_each(?))
                 AND row_key NOT IN (SELECT value FROM json_each(?))
                 AND ${OBSERVED_SOURCE_SQL}
                 AND source NOT IN (${ownedSql})`,
        args: [supersededOrderKeys, incomingKeys, ...owned],
      },
      {
        sql: `DELETE FROM synced_transactions
               WHERE source IN (${ownedSql})
                 AND row_key NOT IN (SELECT value FROM json_each(?))`,
        args: [...owned, incomingKeys],
      },
    ],
    "write",
  );
  // One result per statement, in order, so these are the two deletes; the
  // fallback is only there for the index type.
  const [supersede, removal] = results.slice(payments.length);
  const superseded = supersede?.rowsAffected ?? 0;
  const removed = removal?.rowsAffected ?? 0;
  const rewritten = results
    .slice(0, payments.length)
    .reduce((sum, result) => sum + result.rowsAffected, 0);
  return { removed, changed: removed + superseded + rewritten };
}

/**
 * A `source IN (...)` predicate over one of the checked-in source tuples,
 * against the bare `source` column unless a qualified one is named.
 *
 * The literals come from types/index.ts and can never be user input, which
 * is what makes interpolating them safe. One home for the quoting because
 * two predicates over the same column now exist, and a hand-written second
 * one is how a scoped query quietly stops being scoped.
 */
function sourceInSql(
  sources: readonly PaymentSource[],
  column = "source",
): string {
  return `${column} IN (${sources.map((source) => `'${source}'`).join(", ")})`;
}

/**
 * A provenance column's rank in PAYMENT_SOURCE_RANK, as a SQL expression.
 * Same safety argument as sourceInSql: the column name and every literal
 * come from this file and types/index.ts, never from input.
 */
function sourceRankSql(column: string): string {
  const cases = PAYMENT_SOURCES.map(
    (source) => `WHEN '${source}' THEN ${PAYMENT_SOURCE_RANK[source]}`,
  ).join(" ");
  return `(CASE ${column} ${cases} ELSE 0 END)`;
}

/**
 * The rows that are an environment's settled ledger, as SQL.
 *
 * Every money figure PayPal Emulator shows reads this and nothing else: the Overview
 * aggregates, the Customers list and one customer's profile. Written once
 * because three surfaces disagreeing about what counts is how a doubled
 * gross figure reaches a developer, and only one of the three would be
 * noticed.
 */
const LEDGER_SOURCE_SQL = sourceInSql(LEDGER_PAYMENT_SOURCES);

/**
 * The rows that are an observation: PayPal Emulator saw the payment, PayPal has not
 * reported it yet. The complement of {@link LEDGER_SOURCE_SQL} over the same
 * column, and the only rows {@link forgetObservedPayment} may delete.
 */
const OBSERVED_SOURCE_SQL = sourceInSql(OBSERVED_PAYMENT_SOURCES);

/**
 * The columns the payment mapper actually reads. The `raw` JSON column is a
 * write-only archive of the original API object — selecting it would roughly
 * double the bytes read on every scan for data nothing consumes.
 */
const PAYMENT_COLUMNS =
  "row_key, transaction_id, kind, event_code, status, amount, currency, fee, " +
  "paypal_reference_id, paypal_reference_id_type, refunded_amount, customer, " +
  "customer_name, created_at, updated_at, intent, source";

function rowToPayment(row: Row): StoredPayment {
  const base = {
    // `id` on the record is PayPal Emulator's row key — see types/index.ts. PayPal's
    // transaction_id rides along separately on a reporting row.
    id: String(row.row_key),
    source: parseEnum(row.source, PAYMENT_SOURCES, "reporting"),
    status: parseEnum(row.status, PAYMENT_STATUSES, "PENDING"),
    amount: Number(row.amount),
    currency: String(row.currency),
    fee: row.fee == null ? undefined : Number(row.fee),
    refundedAmount: Number(row.refunded_amount ?? 0) || undefined,
    customer: String(row.customer),
    customerName: row.customer_name ? String(row.customer_name) : undefined,
    createdAt: String(row.created_at),
  };

  // Anything not explicitly stored as an order is a reporting row: the
  // migration in lib/db.ts stamps `kind` on every pre-existing row, and the
  // reporting shape is the one that invents nothing.
  if (String(row.kind) !== "order") {
    return {
      ...base,
      kind: "transaction",
      // PayPal's transaction_id. A row migrated from before the row-key
      // change was keyed BY that id, so the key is the honest fallback for
      // the handful of rows written before the column existed.
      transactionId: row.transaction_id
        ? String(row.transaction_id)
        : String(row.row_key),
      eventCode: row.event_code ? String(row.event_code) : undefined,
      updatedAt: row.updated_at ? String(row.updated_at) : undefined,
      // A row can only reach an Orders-v2-only status by being an order, so
      // fall back rather than let a bad value widen the reporting type.
      status: parseEnum(row.status, REPORTING_STATUSES, "PENDING"),
      paypalReferenceId: row.paypal_reference_id
        ? String(row.paypal_reference_id)
        : undefined,
      paypalReferenceType: row.paypal_reference_id_type
        ? String(row.paypal_reference_id_type)
        : undefined,
    };
  }

  return {
    ...base,
    kind: "order",
    // Orders v2 requires an intent; a row missing one predates the column.
    intent: parseEnum(row.intent, ORDER_INTENTS, "CAPTURE"),
  };
}

export async function getSyncedPayments(
  limit?: number,
): Promise<StoredPayment[]> {
  const db = await getDb();
  // SQLite treats a negative LIMIT as unbounded, so one parameterized query
  // serves capped and uncapped reads alike (and an explicit 0 means 0 rows,
  // not "everything"). Same shape as getSyncRuns/getEvents.
  const result = await db.execute({
    sql: `SELECT ${PAYMENT_COLUMNS} FROM synced_transactions
          ORDER BY created_at DESC, row_key DESC LIMIT ?`,
    args: [limit ?? -1],
  });
  return result.rows.map(rowToPayment);
}

/** True if the payments table has at least one row — a cheap emptiness
 * probe (no full scan) for the offline seed self-heal. */
export async function hasAnyPayments(): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute(`SELECT 1 FROM synced_transactions LIMIT 1`);
  return result.rows.length > 0;
}

/**
 * One entry in the "simulate a dispute against…" picker: the order's own
 * fields, so the picker names its customer the way the Payments list does
 * (`customerLabelFor`, #1090).
 */
export type CompletedOrderChoice = Pick<
  Order,
  "id" | "customer" | "customerName" | "amount" | "currency"
>;

/**
 * Captured emulator ORDERS, newest first, capped — the choices the dispute
 * simulator offers.
 *
 * Selected in SQL rather than by loading every payment and filtering in JS:
 * dispute simulation replays an Orders v2 capture lifecycle, so only
 * `kind = 'order'` rows qualify, and the picker never shows more than a
 * screenful anyway.
 */
export async function getCompletedOrderChoices(
  limit: number,
): Promise<CompletedOrderChoice[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT row_key, customer, customer_name, amount, currency
            FROM synced_transactions
           WHERE kind = 'order' AND status = 'COMPLETED'
           ORDER BY created_at DESC, row_key DESC
           LIMIT ?`,
    args: [limit],
  });
  return result.rows.map((row) => ({
    id: String(row.row_key),
    customer: String(row.customer),
    // The column defaults to '' (lib/db.ts), and an empty name is no name,
    // as rowToPayment reads it.
    customerName: row.customer_name ? String(row.customer_name) : undefined,
    amount: Number(row.amount),
    currency: String(row.currency),
  }));
}

/**
 * Search / date-range / status / type / currency filters for the Payments
 * list.
 *
 * The date bounds compare against `created_at` as TEXT, which is sound
 * because every writer stores the one fixed-width UTC form toUtcIso
 * produces (lib/payment-key.ts): paymentInsert normalises on the way in,
 * and ensureSchema rewrites rows an older build stored (lib/db.ts, #862).
 */
export interface PaymentFilters {
  /**
   * Substring match against PayPal Emulator's row key, PayPal's transaction_id,
   * customer email, and display name. A key lib/payment-key.ts derives
   * starts with the row's transaction_id (see the pre-sync search in
   * lib/paypal.ts, #364), and a row migrated from the pre-row-key shape
   * keeps that id as its key (lib/db.ts, migratePaymentsTable), so for those
   * rows the transaction_id clause adds nothing. It stays because
   * paymentInsert stores whatever key its caller hands it rather than
   * deriving one, so a pasted transaction_id is matched against the column
   * that holds PayPal's own id, not against how a writer keyed the row.
   */
  q?: string;
  /** Inclusive ISO dates (yyyy-mm-dd). */
  from?: string;
  to?: string;
  /**
   * The status the Status column's badge shows, which is not always the
   * stored text: see {@link shownStatus}.
   */
  status?: PaymentStatus;
  /** An Orders v2 order or a Transaction Search reporting row. */
  kind?: PaymentKind;
  /** ISO 4217 code, upper case, as stored. */
  currency?: string;
}

/** The two shapes a Payments row comes in, as the Type column names them. */
export type PaymentKind = PaymentRecord["kind"];

/** Both payment kinds, in the order the Payments page offers them. */
export const PAYMENT_KINDS: readonly PaymentKind[] = ["order", "transaction"];

/**
 * The WHERE clause for {@link PaymentFilters}.
 *
 * Deliberately NOT indexed: status, kind and currency have two to nine
 * values each over a table bounded by a 31-day Transaction Search window
 * plus the emulator's own orders, so an index on any of them would select a
 * large share of the table and SQLite would rightly scan instead, as the
 * page's COUNT(*) already does. The same call as the API log's filters
 * (lib/api-log-store.ts).
 */
function paymentWhere(filters: PaymentFilters): {
  where: string;
  args: (string | number)[];
} {
  const clauses: string[] = [];
  const args: (string | number)[] = [];
  if (filters.q) {
    // Every wildcard in the query text is escaped: searching for "50%" means
    // the literal characters, not "starts with 50".
    clauses.push(
      `(row_key LIKE ? ${LIKE_ESCAPE} OR transaction_id LIKE ? ${LIKE_ESCAPE} ` +
        `OR customer LIKE ? ${LIKE_ESCAPE} ` +
        `OR customer_name LIKE ? ${LIKE_ESCAPE})`,
    );
    const like = likeContains(filters.q);
    args.push(like, like, like, like);
  }
  if (filters.from) {
    clauses.push("created_at >= ?");
    args.push(filters.from);
  }
  if (filters.to) {
    // Inclusive end date: everything before the NEXT day's midnight. Every
    // parseable value this build writes is `…SS.sssZ` (toUtcIso), but a
    // value toUtcIso could not parse is stored as it arrived, and an older
    // build sharing the data directory can write the old form until the
    // next open rewrites it (lib/db.ts, normalizeStoredTimestamps). A
    // same-day cutoff would meet those: "…T23:59:59Z" sorts AFTER
    // "…T23:59:59.999Z" as text. A day boundary is immune to that.
    const midnight = Date.parse(`${filters.to}T00:00:00.000Z`);
    clauses.push("created_at < ?");
    args.push(
      Number.isNaN(midnight)
        ? filters.to
        : new Date(midnight + 24 * 60 * 60 * 1000).toISOString(),
    );
  }
  if (filters.status === "PENDING") {
    // Every row the badge shows as PENDING (shownStatus): stored PENDING,
    // stored as something this build does not know, or an order-only
    // status on a reporting row. Without the last two arms a row reading
    // PENDING is missing under the PENDING chip.
    clauses.push(
      `(status = 'PENDING' OR status NOT IN (${PAYMENT_STATUSES.map(() => "?").join(", ")}) ` +
        `OR (kind <> 'order' AND status IN (${ORDER_ONLY_STATUSES.map(() => "?").join(", ")})))`,
    );
    args.push(...PAYMENT_STATUSES, ...ORDER_ONLY_STATUSES);
  } else if (filters.status) {
    // An order-only status matches orders only: a reporting row stored
    // with one reads PENDING, so it belongs to that chip instead.
    clauses.push(
      ORDER_ONLY_STATUSES.includes(filters.status)
        ? "status = ? AND kind = 'order'"
        : "status = ?",
    );
    args.push(filters.status);
  }
  if (filters.kind) {
    // rowToPayment reads anything not stored as an order as a reporting
    // row, so the filter has to draw the same line or a row could show as
    // "Transaction" and still be missing under that chip.
    clauses.push(
      filters.kind === "order" ? "kind = 'order'" : "kind <> 'order'",
    );
  }
  if (filters.currency) {
    clauses.push("currency = ?");
    args.push(filters.currency);
  }
  return {
    where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    args,
  };
}

/**
 * One page of payments, newest first (uses idx_st_created_at).
 *
 * row_key breaks ties on created_at. Reporting rows routinely share a
 * timestamp to the second — two events on one transaction especially — and
 * SQLite is free to return equal-ranked rows in any order, so without a total
 * ordering the same row could appear on page 2 and again on page 3 while
 * another never appears at all.
 */
export async function getPaymentsPage(
  limit: number,
  offset: number,
  filters: PaymentFilters = {},
): Promise<StoredPayment[]> {
  const db = await getDb();
  const { where, args } = paymentWhere(filters);
  const result = await db.execute({
    sql: `SELECT ${PAYMENT_COLUMNS} FROM synced_transactions ${where}
          ORDER BY created_at DESC, row_key DESC LIMIT ? OFFSET ?`,
    args: [...args, limit, offset],
  });
  return result.rows.map(rowToPayment);
}

/** Total number of stored payments matching the filters. */
export async function countPayments(
  filters: PaymentFilters = {},
): Promise<number> {
  const db = await getDb();
  const { where, args } = paymentWhere(filters);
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
 * Both payment kinds count toward the same figures — only the row's status
 * matters (COMPLETED / PARTIALLY_REFUNDED and the reversal rows), whether it
 * came from Transaction Search or from an order the emulator captured.
 *
 * What does NOT count is a row PayPal Emulator observed ahead of PayPal: an order
 * seen through the recording proxy, or fetched by id after an approval
 * return. Those are real, and they are on the Payments page marked as such,
 * but they are not the account's published ledger: they carry no PayPal fee,
 * and the reporting row for the same payment lands later and would then be
 * counted twice. A duplicate line in a list is a nuisance a developer can
 * read; a doubled gross figure is not (#325). Offline the emulator IS the
 * ledger, which is why it is in the list and the observations are not.
 *
 * Known limitation: Transaction Search only flips the status on a full
 * reversal, so partial refunds of synced rows are not reflected in `refunded`.
 *
 * A refund is capped at the capture it came from, because `refunded_amount`
 * is an unconstrained stored number: REAL NOT NULL DEFAULT 0 with no CHECK
 * (lib/db.ts), and the status round-trips from PayPal Emulator versions that wrote
 * these rows differently (types/index.ts). The only code that COMPUTES one
 * caps it at the remaining balance (lib/emulator/handlers/payments.ts
 * refuses more, disputes.ts clamps to it); {@link paymentInsert} then
 * persists whatever a record carries, so what a row holds is not what a
 * writer intended, and this read is what has to be total over the column's
 * real domain. Uncapped, `refunded` claims more money went back than ever
 * came in and `net` reads as a loss on a payment the account was paid for.
 * The rule is one decision shared with {@link CUSTOMER_SPEND_SQL}, which
 * caps the same subtraction from the other side, and it is what makes kept
 * plus returned equal the capture for every row (#319).
 */
export async function getPaymentAggregates(): Promise<{
  revenue: CurrencyBreakdown[];
  completedPayments: number;
}> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT
       currency,
       ROUND(COALESCE(SUM(CASE WHEN amount > 0 AND status IN ('COMPLETED','REFUNDED','PARTIALLY_REFUNDED') THEN amount END), 0), 2) AS gross,
       ROUND(COALESCE(SUM(CASE WHEN amount > 0 AND status = 'REFUNDED' THEN amount
                         WHEN amount > 0 AND status = 'PARTIALLY_REFUNDED' THEN MIN(refunded_amount, amount) END), 0), 2) AS refunded,
       ROUND(COALESCE(-SUM(fee), 0), 2) AS fees,
       COUNT(CASE WHEN amount > 0 AND status = 'COMPLETED' THEN 1 END) AS completed
     FROM synced_transactions
     WHERE ${LEDGER_SOURCE_SQL}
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
      // Rounded again after the subtraction: each input is exact to the cent
      // by here, but their difference in binary floating point is not, and
      // this is the figure the Overview and the MCP tools report.
      net: roundMinorUnits(gross - refunded - fees),
    });
  }
  return { revenue, completedPayments };
}

/**
 * Every currency a stored payment is denominated in, ledger or observed.
 *
 * Separate from {@link getPaymentAggregates} on purpose. The aggregates are
 * money, so they read {@link LEDGER_SOURCE_SQL} and leave observations out;
 * the Payments page lists those rows anyway, marked as observed. Feeding the
 * currency filter from the aggregate therefore offered no EUR while an EUR
 * order seen through the recording proxy sat in the table, and the developer
 * could not filter to the only currency on screen.
 *
 * DISTINCT over an unindexed column is a scan, which is affordable here and
 * nowhere near a money path: one column, no JSON, on the same table the page
 * has already counted for its pagination.
 */
export async function getPaymentCurrencies(): Promise<string[]> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT DISTINCT currency FROM synced_transactions ORDER BY currency`,
  );
  return result.rows.map((row) => String(row.currency));
}

/** The statuses and kinds the Payments page offers as filter chips. */
export interface PaymentFacets {
  statuses: PaymentStatus[];
  kinds: PaymentKind[];
}

/**
 * The facets of a set of rows, in the order the chips list them
 * ({@link PAYMENT_STATUSES}, {@link PAYMENT_KINDS}). A status is read the
 * way the badge shows it ({@link shownStatus}), so a chip never names
 * stored text the table labels differently, and a kind the way rowToPayment
 * reads it.
 */
export function paymentFacetsOf(
  rows: Iterable<{ status: string; kind: string }>,
): PaymentFacets {
  const statuses = new Set<PaymentStatus>();
  const kinds = new Set<PaymentKind>();
  for (const row of rows) {
    statuses.add(shownStatus(row.status, row.kind));
    kinds.add(row.kind === "order" ? "order" : "transaction");
  }
  return {
    statuses: PAYMENT_STATUSES.filter((status) => statuses.has(status)),
    kinds: PAYMENT_KINDS.filter((kind) => kinds.has(kind)),
  };
}

/**
 * Every status and kind the stored payments hold, ledger or observed, for
 * the same reason {@link getPaymentCurrencies} reads every row: a chip has to
 * exist for any row on the page. One GROUP BY over two short text columns,
 * so a handful of rows comes back however large the table is.
 */
export async function getPaymentFacets(): Promise<PaymentFacets> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT status, kind FROM synced_transactions GROUP BY status, kind`,
  );
  return paymentFacetsOf(
    result.rows.map((row) => ({
      status: String(row.status),
      kind: String(row.kind),
    })),
  );
}

/**
 * Insert (or replace) a single payment row without wiping the table.
 *
 * Used by the offline emulator (so orders created through the developer's
 * SDK appear alongside the seeded sample data), by the approval return, and
 * by the recording proxy. `source` is required because those three writers
 * mean three different things about how far PayPal has got with the payment
 * (types/index.ts, PaymentSource), and the Overview figures read it.
 */
export async function insertPayment(
  payment: PaymentRecord,
  source: PaymentSource,
): Promise<void> {
  const db = await getDb();
  await db.execute(paymentInsert(payment, source));
}

/**
 * Store a capture webhook's observation of `order` as a `webhook` row,
 * unless the ledger already holds the order's payment: a `reporting` row
 * names it through `paypal_reference_id` with type `ODR`. Resolves true
 * when a row was written or changed, false when nothing moved.
 *
 * The same rule replacePayments uses to decide which observation a
 * reporting row replaces, asked from the other side: an observation of an
 * order the ledger reports is one the sync has already replaced, so writing
 * it again lists the payment twice (#334). The check and the write are one
 * statement (paymentInsert's `unlessOrderReported`), so a sync that commits
 * while the caller is still reading cannot slip a reporting row in between
 * (#1159).
 */
export async function insertWebhookObservation(order: Order): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute(
    paymentInsert(order, "webhook", { unlessOrderReported: order.id }),
  );
  return result.rowsAffected > 0;
}

/**
 * Forget one observation: a payment PayPal Emulator recorded ahead of PayPal, which
 * PayPal is never going to report.
 *
 * Two cases produce a row nothing can ever supersede, both of them normal
 * (#339). An abandoned checkout: the order was created, maybe approved, and
 * never captured, so Transaction Search has nothing to publish about it. And
 * two profiles: the proxy relays the developer's own bearer, but the row
 * lands in the profile file PayPal Emulator has selected, so an order belonging to
 * another account can never be named by this account's reporting rows.
 *
 * The provenance test is IN the statement rather than a read followed by a
 * delete, so the check and the delete cannot disagree under a concurrent
 * sync: a `reporting` or `emulator` row matches nothing here whatever id it
 * is handed. Those rows belong to the sync and the reseed, which own them
 * wholesale through {@link replacePayments}, and to the Settings danger zone.
 *
 * Returns whether a row actually went, so a caller can tell a refusal from a
 * delete instead of reporting a no-op as success.
 */
export async function forgetObservedPayment(rowKey: string): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute({
    sql: `DELETE FROM synced_transactions
           WHERE row_key = ? AND ${OBSERVED_SOURCE_SQL}`,
    args: [rowKey],
  });
  return result.rowsAffected > 0;
}

/**
 * Look up a single payment by PayPal Emulator's row key, or null if it doesn't exist.
 *
 * A row key is what every PayPal Emulator URL and link carries. PayPal's
 * transaction_id is accepted as a FALLBACK — but only when it identifies
 * exactly one row, so that a link saved before the row-key change (and a
 * transaction_id pasted straight from the PayPal dashboard) still resolves,
 * while an id covering several reporting rows resolves to none of them rather
 * than picking one arbitrarily. Callers that want to show the choice can ask
 * countPaymentsByTransactionId() how many there were.
 */
export async function getPaymentById(
  id: string,
): Promise<StoredPayment | null> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${PAYMENT_COLUMNS} FROM synced_transactions
          WHERE row_key = ? LIMIT 1`,
    args: [id],
  });
  const row = result.rows[0];
  if (row) return rowToPayment(row);

  // LIMIT 2 — enough to tell "one match" from "more than one", and no more.
  const byTransactionId = await db.execute({
    sql: `SELECT ${PAYMENT_COLUMNS} FROM synced_transactions
          WHERE transaction_id = ? LIMIT 2`,
    args: [id],
  });
  const [unique] = byTransactionId.rows;
  return byTransactionId.rows.length === 1 && unique
    ? rowToPayment(unique)
    : null;
}

/**
 * How many stored rows PayPal reported under one transaction_id. Lets the
 * detail page tell "no such payment" apart from "that transaction_id covers
 * several reporting rows — pick one", instead of showing a bare not-found.
 */
export async function countPaymentsByTransactionId(
  transactionId: string,
): Promise<number> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT COUNT(*) AS count FROM synced_transactions
          WHERE transaction_id = ?`,
    args: [transactionId],
  });
  return Number(result.rows[0]?.count ?? 0);
}

/**
 * The row key each (id, kind) pair addresses, keyed by resourceRefKey(). A
 * pair the store cannot resolve to exactly ONE row of that kind is absent
 * from the answer rather than present with a guess.
 *
 * This is what a timeline link has to carry. `/dashboard/payments/<id>`
 * resolves through {@link getPaymentById}, which answers on `row_key` first,
 * so an id string that is BOTH an Orders v2 id and a reporting row's
 * transaction_id opened the ORDER from a link the transaction view emitted
 * (issue #384). PayPal promises no such thing as "an order id can never
 * equal a transaction id", and PayPal Emulator keeps the two records apart
 * everywhere else, so the link resolves the kind it came from:
 *
 *   - `order` — the `row_key` row, and only when that row really is an
 *     order. An order's row key IS its Orders v2 id (lib/payment-key.ts).
 *   - `transaction` — the reporting row PayPal published under this
 *     transaction_id, and only when exactly one row answers to it. Two
 *     rows sharing one is documented and ordinary, and picking either is
 *     how the wrong row reaches the developer.
 *
 * One round trip per kind for the whole page, because the Correlation panel
 * asks about every id every listed call named: a lookup per ref would be an
 * N+1 over a page of up to 100 rows. Bounded by the rows a page shows
 * (UNFILTERED_PAGE_SIZE unfiltered, FILTERED_PAGE_SIZE otherwise, both in
 * app/dashboard/requests/page.tsx) times MAX_RESOURCE_REFS
 * (lib/request-correlation.ts), so 2,000 distinct ids at the very most.
 *
 * Reads: orders by primary key, reporting rows through idx_st_txn_id.
 */
export async function resolvePaymentRowKeys(
  refs: readonly PaymentRecordRef[],
): Promise<Record<string, string>> {
  const orderIds = [
    ...new Set(refs.flatMap((ref) => (ref.kind === "order" ? ref.id : []))),
  ];
  const transactionIds = [
    ...new Set(
      refs.flatMap((ref) => (ref.kind === "transaction" ? ref.id : [])),
    ),
  ];
  if (orderIds.length === 0 && transactionIds.length === 0) return {};

  const db = await getDb();
  const [orders, transactions] = await Promise.all([
    orderIds.length === 0
      ? undefined
      : db.execute({
          sql: `SELECT row_key FROM synced_transactions
                 WHERE kind = 'order'
                   AND row_key IN (${orderIds.map(() => "?").join(", ")})`,
          args: orderIds,
        }),
    transactionIds.length === 0
      ? undefined
      : db.execute({
          // HAVING COUNT(*) = 1 drops a transaction_id covering several
          // rows, so each surviving group is one row and MIN(row_key) is
          // that row's key. Grouping in SQL also caps the answer at one row
          // per id asked about, however many rows share one.
          sql: `SELECT transaction_id, MIN(row_key) AS row_key
                  FROM synced_transactions
                 WHERE kind = 'transaction'
                   AND transaction_id IN (${transactionIds
                     .map(() => "?")
                     .join(", ")})
                 GROUP BY transaction_id
                HAVING COUNT(*) = 1`,
          args: transactionIds,
        }),
  ]);

  const resolved: Record<string, string> = {};
  for (const row of orders?.rows ?? []) {
    const rowKey = String(row.row_key);
    resolved[resourceRefKey("order", rowKey)] = rowKey;
  }
  for (const row of transactions?.rows ?? []) {
    resolved[resourceRefKey("transaction", String(row.transaction_id))] =
      String(row.row_key);
  }
  return resolved;
}

/**
 * Look up an Orders v2 order by id. Returns null when the id belongs to a
 * reporting transaction — the Orders v2 endpoints must not act on one, since
 * it has no order lifecycle to advance.
 */
export async function getOrderById(id: string): Promise<Order | null> {
  const payment = await getPaymentById(id);
  return payment && isOrder(payment) ? payment : null;
}

/**
 * The Transaction Search rows that NAME an order as their reference, through
 * PayPal's own `paypal_reference_id` with type `ODR`.
 *
 * The journey inspector's later-match read (#356). Deliberately a separate
 * query rather than part of any order lookup: reporting reconciles hours
 * after the fact, the row is a different object with its own id, and code
 * that fetched both together would be one refactor away from merging them.
 * Bounded, and ordered oldest first like every other journey read. The
 * order-reference lookup is idx_st_reference (paypal_reference_id,
 * paypal_reference_id_type) in lib/db.ts, so the two equality predicates
 * are one index lookup rather than a scan of every synced transaction.
 */
export async function getReportedTransactionsForOrder(
  orderId: string,
  limit: number,
): Promise<
  Array<{
    transactionId: string;
    status: string;
    amount: number;
    currency: string;
    createdAt: string;
  }>
> {
  if (!orderId) return [];
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT transaction_id, status, amount, currency, created_at
            FROM synced_transactions
           WHERE kind = 'transaction'
             AND paypal_reference_id = ?
             AND paypal_reference_id_type = 'ODR'
           ORDER BY created_at, row_key
           LIMIT ?`,
    args: [orderId, limit],
  });
  return result.rows.flatMap((row) => {
    const transactionId = row.transaction_id ? String(row.transaction_id) : "";
    if (!transactionId) return [];
    return [
      {
        transactionId,
        status: String(row.status ?? ""),
        amount: Number(row.amount ?? 0),
        currency: String(row.currency ?? ""),
        createdAt: String(row.created_at ?? ""),
      },
    ];
  });
}

/**
 * Update the status of a stored payment (e.g. PENDING → COMPLETED), keyed by
 * PayPal Emulator's row key. Only orders reach here, and an order's row key is its
 * Orders v2 id.
 */
export async function setPaymentStatus(
  id: string,
  status: PaymentStatus,
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE synced_transactions SET status = ? WHERE row_key = ?`,
    args: [status, id],
  });
}

/** Record a refund against one row key: the new running total and status. */
export async function setPaymentRefund(
  id: string,
  refundedAmount: number,
  status: PaymentStatus,
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE synced_transactions SET refunded_amount = ?, status = ?
          WHERE row_key = ?`,
    args: [refundedAmount, status, id],
  });
}

/**
 * Set an order's patchable money and payer in place (backs the emulator's
 * PATCH /v2/checkout/orders/{id}). Only the fields the caller supplied, so a
 * shipping-address patch never blanks the amount.
 *
 * The amount has to land in the ROW rather than beside it: it is what the
 * dashboard totals, what the capture moves, and what the
 * PAYMENT.CAPTURE.COMPLETED resource carries — a patched order whose amount
 * lived elsewhere would capture the pre-patch figure.
 */
export async function setOrderDetails(
  id: string,
  fields: { amount?: number; currency?: string; customer?: string },
): Promise<void> {
  const assignments: string[] = [];
  const args: (string | number)[] = [];
  if (fields.amount !== undefined) {
    assignments.push("amount = ?");
    args.push(roundMinorUnits(fields.amount));
  }
  if (fields.currency !== undefined) {
    assignments.push("currency = ?");
    args.push(fields.currency);
  }
  if (fields.customer !== undefined) {
    assignments.push("customer = ?");
    args.push(fields.customer);
  }
  if (assignments.length === 0) return;
  const db = await getDb();
  await db.execute({
    sql: `UPDATE synced_transactions SET ${assignments.join(", ")}
          WHERE row_key = ?`,
    args: [...args, id],
  });
}

// ─── Plans ────────────────────────────────────────────────────────────────────

export async function hasSyncedPlans(): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT last_synced FROM sync_meta WHERE data_type = 'plans' LIMIT 1`,
  );
  const [row] = result.rows;
  return row !== undefined && row.last_synced !== null;
}

/**
 * How many rows a whole-table swap changes: ids that are new or whose stored
 * `raw` differs from what is about to be written, plus ids that go. Each
 * swap writes `raw` as the JSON of the mapped record, so equal text means
 * the row would read exactly as it does now (#334).
 */
function swapChanges(
  stored: ReadonlyArray<Row>,
  incoming: ReadonlyArray<{ id: string; raw: string }>,
): number {
  const before = new Map(
    stored.map((row) => [String(row.id), String(row.raw ?? "")]),
  );
  const after = new Set(incoming.map((row) => row.id));
  const written = incoming.filter((row) => before.get(row.id) !== row.raw);
  const dropped = [...before.keys()].filter((id) => !after.has(id));
  return written.length + dropped.length;
}

const PLAN_COLUMNS =
  "id, product_id, name, description, price, currency, price_known, " +
  "interval_unit, interval_count, subscribers, status, trial_price, " +
  "trial_days, created_at, billing_cycles";

/**
 * One plan row, written the same way by a sync and by the emulator's create.
 * No price is written as 0 and '' with price_known 0, the way a subscriber's
 * is: the row never names a currency PayPal did not (#890).
 *
 * `verb` is the caller's: a create replaces a plan of the same id, while the
 * full swap in replacePlans keeps a plain INSERT, as replaceProducts does, so
 * a duplicate id in PayPal's list fails the batch and leaves the stored rows.
 */
function planInsert(p: BillingPlan, verb: "INSERT" | "INSERT OR REPLACE") {
  return {
    sql: `${verb} INTO synced_plans (${PLAN_COLUMNS}, raw)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      p.id,
      p.productId ?? null,
      p.name,
      p.description,
      p.price?.amount ?? 0,
      p.price?.currency ?? "",
      p.price ? 1 : 0,
      p.interval,
      p.intervalCount,
      p.subscribers,
      p.status,
      p.trial?.price ?? null,
      p.trial?.days ?? null,
      toUtcIso(p.createdAt),
      p.billingCycles ? JSON.stringify(p.billingCycles) : null,
      JSON.stringify(p),
    ],
  };
}

/** Swap the stored plans for `plans`; `changed` as in {@link swapChanges}. */
export async function replacePlans(
  plans: BillingPlan[],
): Promise<{ changed: number }> {
  const db = await getDb();
  const stored = await db.execute(`SELECT id, raw FROM synced_plans`);
  const changed = swapChanges(
    stored.rows,
    plans.map((p) => ({ id: p.id, raw: JSON.stringify(p) })),
  );
  // Atomic swap — see replacePayments.
  await db.batch(
    [`DELETE FROM synced_plans`, ...plans.map((p) => planInsert(p, "INSERT"))],
    "write",
  );
  return { changed };
}

export async function getSyncedPlans(limit?: number): Promise<BillingPlan[]> {
  const db = await getDb();
  // Negative LIMIT = unbounded; see getSyncedPayments.
  const result = await db.execute({
    sql: `SELECT ${PLAN_COLUMNS}
          FROM synced_plans ORDER BY created_at DESC LIMIT ?`,
    args: [limit ?? -1],
  });
  return result.rows.map((row): BillingPlan => {
    // A plan created through the emulator keeps the cycles it declared; a
    // synced or seeded one has none. Narrowed rather than asserted, because
    // a column holding valid JSON that is not a list of objects would
    // otherwise be served as it stands, or take every plan down with it: a
    // value this read cannot use is the same answer as none, and that row
    // reads as it always did (issue #370).
    const stored: unknown = parseJson<unknown>(row.billing_cycles, null);
    const billingCycles =
      Array.isArray(stored) &&
      stored.every(
        (cycle) =>
          typeof cycle === "object" && cycle !== null && !Array.isArray(cycle),
      )
        ? (stored as Array<Record<string, unknown>>)
        : [];
    return {
      id: String(row.id),
      ...(row.product_id ? { productId: String(row.product_id) } : {}),
      name: String(row.name),
      description: String(row.description),
      // Null where price_known says the plan states no fixed price: the
      // price and currency columns then hold 0 and '' and mean nothing.
      price:
        Number(row.price_known) === 0
          ? null
          : { amount: Number(row.price), currency: String(row.currency) },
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
      ...(billingCycles.length > 0 ? { billingCycles } : {}),
    };
  });
}

/** Insert a single plan (emulator plan-create endpoint). */
export async function insertPlan(plan: BillingPlan): Promise<void> {
  const db = await getDb();
  await db.execute(planInsert(plan, "INSERT OR REPLACE"));
}

/**
 * Set a plan's price in place (backs the update-pricing-schemes endpoint).
 * Amount and currency together, so a plan stored with no fixed price is
 * priced in the currency the new scheme names rather than an older one.
 */
export async function setPlanPrice(id: string, price: Money): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE synced_plans SET price = ?, currency = ?, price_known = 1
          WHERE id = ?`,
    args: [price.amount, price.currency, id],
  });
}

/**
 * Set a plan's trial price in place. Same endpoint as setPlanPrice: a
 * pricing scheme naming the TRIAL cycle reprices the trial, which is its own
 * column because the trial length lives beside it and buildBillingCycles
 * reads both. Only the price moves: a reprice does not change how long the
 * trial runs, and a plan with no trial has no trial to reprice.
 */
export async function setPlanTrialPrice(
  id: string,
  price: number,
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE synced_plans SET trial_price = ? WHERE id = ? AND trial_days IS NOT NULL`,
    args: [price, id],
  });
}

/**
 * Rewrite a plan's declared billing cycles (backs the same endpoint: a price
 * update has to reach the cycle it repriced, or the read keeps answering the
 * price the create declared). The whole list is written at once because a
 * cycle's sequence is its identity, not its row.
 */
export async function setPlanBillingCycles(
  id: string,
  cycles: Array<Record<string, unknown>>,
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE synced_plans SET billing_cycles = ? WHERE id = ?`,
    args: [JSON.stringify(cycles), id],
  });
}

/**
 * Set a plan's mutable metadata in place (backs the emulator's
 * PATCH /v1/billing/plans/{id}). Only the fields PayPal lets you patch, and
 * only the ones the caller actually supplied — a rename must not blank a
 * description.
 */
export async function setPlanDetails(
  id: string,
  fields: { name?: string; description?: string },
): Promise<void> {
  const assignments: string[] = [];
  const args: (string | number)[] = [];
  if (fields.name !== undefined) {
    assignments.push("name = ?");
    args.push(fields.name);
  }
  if (fields.description !== undefined) {
    assignments.push("description = ?");
    args.push(fields.description);
  }
  if (assignments.length === 0) return;
  const db = await getDb();
  await db.execute({
    sql: `UPDATE synced_plans SET ${assignments.join(", ")} WHERE id = ?`,
    args: [...args, id],
  });
}

/** Set a plan's status (backs the emulator's plan activate/deactivate). */
export async function setPlanStatus(
  id: string,
  status: BillingPlan["status"],
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE synced_plans SET status = ? WHERE id = ?`,
    args: [status, id],
  });
}

// ─── Catalog products ─────────────────────────────────────────────────────────
//
// Parents of billing plans. Kept in their own table so the emulator can list
// them and validate that a plan-create references a product that exists.

export async function getSyncedProducts(): Promise<Product[]> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT id, name, description, type, category, created_at
     FROM synced_products ORDER BY created_at DESC`,
  );
  return result.rows.map((row): Product => ({
    id: String(row.id),
    name: String(row.name),
    description: String(row.description),
    type: String(row.type),
    category: String(row.category),
    createdAt: String(row.created_at),
  }));
}

/** Look up a single product by id, or null. */
export async function getProductById(id: string): Promise<Product | null> {
  const db = await getDb();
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
  const db = await getDb();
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
      // Normalised as planInsert's is: getSyncedProducts orders this column
      // as TEXT, and `raw` keeps the value as it arrived (#911).
      toUtcIso(product.createdAt),
      JSON.stringify(product),
    ],
  });
}

/**
 * Swap the whole product table for the set handed in — the sample seeder,
 * which owns the offline catalog the same way it owns the plans that bill for
 * it (lib/emulator/seed.ts). Atomic, like replacePlans: a reader between the
 * delete and the insert would see a plan whose product had vanished, and the
 * plan create validates against exactly that table.
 */
export async function replaceProducts(products: Product[]): Promise<void> {
  const db = await getDb();
  await db.batch(
    [
      `DELETE FROM synced_products`,
      ...products.map((product) => ({
        sql: `INSERT INTO synced_products
                (id, name, description, type, category, created_at, raw)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [
          product.id,
          product.name,
          product.description,
          product.type,
          product.category,
          toUtcIso(product.createdAt),
          JSON.stringify(product),
        ],
      })),
    ],
    "write",
  );
}

// ─── Webhook endpoints ────────────────────────────────────────────────────────

export async function hasSyncedWebhookEndpoints(): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT last_synced FROM sync_meta WHERE data_type = 'webhook_endpoints' LIMIT 1`,
  );
  const [row] = result.rows;
  return row !== undefined && row.last_synced !== null;
}

/** Swap the stored endpoints; `changed` as in {@link swapChanges}. */
export async function replaceWebhookEndpoints(
  endpoints: WebhookEndpoint[],
): Promise<{ changed: number }> {
  const db = await getDb();
  const stored = await db.execute(
    `SELECT id, raw FROM synced_webhook_endpoints`,
  );
  const changed = swapChanges(
    stored.rows,
    endpoints.map((e) => ({ id: e.id, raw: JSON.stringify(e) })),
  );
  // Atomic swap — see replacePayments.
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
          // Normalised as planInsert's is: getSyncedWebhookEndpoints orders
          // this column as TEXT, and `raw` keeps the value as it arrived (#911).
          toUtcIso(e.createdAt),
          JSON.stringify(e),
        ],
      })),
    ],
    "write",
  );
  return { changed };
}

export async function getSyncedWebhookEndpoints(): Promise<WebhookEndpoint[]> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT id, url, events, created_at
     FROM synced_webhook_endpoints ORDER BY created_at DESC`,
  );
  return result.rows.map((row): WebhookEndpoint => ({
    id: String(row.id),
    url: String(row.url),
    events: parseJson<string[]>(row.events, []),
    createdAt: String(row.created_at),
  }));
}

/** Insert a single endpoint (created from PayPal Emulator or via the emulator). */
export async function insertWebhookEndpoint(
  endpoint: WebhookEndpoint,
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `INSERT OR REPLACE INTO synced_webhook_endpoints (id, url, events, created_at, raw)
          VALUES (?, ?, ?, ?, ?)`,
    args: [
      endpoint.id,
      endpoint.url,
      JSON.stringify(endpoint.events),
      toUtcIso(endpoint.createdAt),
      JSON.stringify(endpoint),
    ],
  });
}

/** Remove a single endpoint from the local cache (after deleting it in PayPal). */
export async function removeWebhookEndpoint(id: string): Promise<void> {
  const db = await getDb();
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
  "id, plan_id, plan_name, email, status, next_billing_date, amount, currency, " +
  "price_known, trial_ends_at, status_reason, outstanding_balance, overrides, " +
  "created_at";

/**
 * The stored price, or null where `price_known` says nothing stated one: the
 * amount and currency columns then hold 0 and '' (or, on a row the #881
 * backfill marked, the 0 USD an older build invented) and mean nothing.
 */
function subscriberPrice(row: Row): Money | null {
  if (Number(row.price_known) === 0) return null;
  return { amount: Number(row.amount), currency: String(row.currency) };
}

function rowToSubscriber(row: Row): Subscriber {
  // Both are absent on the overwhelming majority of subscriptions — nothing
  // is owed and nothing has been patched — and absent is how they are
  // reported, exactly like trialEndsAt: a subscriber row carries the facts
  // about it, not a default for every field it could have had.
  const outstandingBalance = roundMinorUnits(
    Number(row.outstanding_balance ?? 0),
  );
  const overrides = parseJson<SubscriptionOverrides>(row.overrides, {});

  return {
    id: String(row.id),
    planId: String(row.plan_id),
    planName: String(row.plan_name),
    email: String(row.email),
    // The stored value is a row PayPal Emulator wrote, but not necessarily one THIS
    // build understands: a newer build (or a status PayPal added) writes a
    // value the union does not carry, and it must read back as UNKNOWN
    // rather than as some other status that happens to be the fallback.
    status: parseSubscriptionStatus(row.status),
    nextBillingDate: String(row.next_billing_date),
    price: subscriberPrice(row),
    trialEndsAt: row.trial_ends_at ? String(row.trial_ends_at) : undefined,
    statusReason: row.status_reason ? String(row.status_reason) : undefined,
    ...(outstandingBalance ? { outstandingBalance } : {}),
    ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
    createdAt: String(row.created_at),
  };
}

/**
 * Subscribers newest-first, optionally capped (LIMIT in SQL). `offset` skips
 * that many rows first, so a caller pages with `countSubscribers` as the
 * total, the same pair getCustomerSummariesPage and countCustomers form.
 */
export async function getSubscribers(
  limit?: number,
  offset = 0,
): Promise<Subscriber[]> {
  const db = await getDb();
  // Negative LIMIT = unbounded; see getSyncedPayments. The id breaks a
  // created_at tie, so a row can never appear on two pages or on none.
  const result = await db.execute({
    sql: `SELECT ${SUBSCRIBER_COLUMNS} FROM subscribers
          ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    args: [limit ?? -1, offset],
  });
  return result.rows.map(rowToSubscriber);
}

/**
 * How many of one customer's rows the customer profile reads.
 *
 * That page is a recent history, not a ledger: it used to load every
 * payment a repeat buyer had ever made in order to render a table
 * (tests/unit/bounded-reads.test.ts). 50 is the Payments page's page size,
 * and every figure the profile shows beside the two lists is counted in SQL
 * so none of them shrinks with this cap.
 */
export const CUSTOMER_HISTORY_LIMIT = 50;

/** One customer's subscriptions: a capped list, uncapped counts. */
export interface SubscribersByEmail {
  /** Newest first, at most `limit` rows. */
  subscribers: Subscriber[];
  /** Every subscription stored for the email, cap or no cap. */
  total: number;
  /** …of which ACTIVE. */
  active: number;
  /** Earliest created_at across them all, null when the email has none. */
  firstSeen: string | null;
}

/**
 * One customer's subscriptions, newest first (uses idx_sub_email).
 *
 * The counts come from their own aggregate rather than from the returned
 * rows: `total` is what the profile has to say it is showing part of.
 */
export async function getSubscribersByEmail(
  email: string,
  limit: number = CUSTOMER_HISTORY_LIMIT,
): Promise<SubscribersByEmail> {
  const db = await getDb();
  const [listResult, countResult] = await Promise.all([
    db.execute({
      sql: `SELECT ${SUBSCRIBER_COLUMNS} FROM subscribers
            WHERE email = ? ORDER BY created_at DESC LIMIT ?`,
      args: [email, limit],
    }),
    db.execute({
      sql: `SELECT COUNT(*) AS total,
              COUNT(CASE WHEN status = 'ACTIVE' THEN 1 END) AS active,
              MIN(created_at) AS first_seen
            FROM subscribers WHERE email = ?`,
      args: [email],
    }),
  ]);
  const counts = countResult.rows[0];
  return {
    subscribers: listResult.rows.map(rowToSubscriber),
    total: Number(counts?.total ?? 0),
    active: Number(counts?.active ?? 0),
    firstSeen: counts?.first_seen == null ? null : String(counts.first_seen),
  };
}

/** Look up a single subscriber by subscription id, or null. */
export async function getSubscriberById(
  id: string,
): Promise<Subscriber | null> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT ${SUBSCRIBER_COLUMNS}
          FROM subscribers WHERE id = ? LIMIT 1`,
    args: [id],
  });
  const row = result.rows[0];
  return row ? rowToSubscriber(row) : null;
}

export async function hasSubscribers(): Promise<boolean> {
  const db = await getDb();
  const result = await db.execute(`SELECT 1 FROM subscribers LIMIT 1`);
  return result.rows.length > 0;
}

/** Number of subscribers currently in ACTIVE status. */
export async function countActiveSubscribers(): Promise<number> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT COUNT(*) AS count FROM subscribers WHERE status = 'ACTIVE'`,
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** Total stored subscribers, whatever their status. */
export async function countSubscribers(): Promise<number> {
  const db = await getDb();
  const result = await db.execute(`SELECT COUNT(*) AS count FROM subscribers`);
  return Number(result.rows[0]?.count ?? 0);
}

/**
 * ACTIVE subscribers per plan id, counted in SQL (uses idx_sub_plan_id).
 *
 * The Subscriptions page shows this figure on every plan card, and used to
 * get it by loading every subscriber row and tallying them in JS — a whole
 * table read for a number the database can produce from an index. It has to
 * be counted separately from the rows the page LISTS, too: the list is
 * capped, and a plan's subscriber count must not depend on how many rows
 * happened to fit on screen.
 *
 * PayPal's plans API reports no subscriber count (sync stores 0), so this is
 * the only truthful source for it.
 */
export async function countActiveSubscribersByPlan(): Promise<
  Record<string, number>
> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT plan_id, COUNT(*) AS count FROM subscribers
      WHERE status = 'ACTIVE'
      GROUP BY plan_id`,
  );
  const counts: Record<string, number> = {};
  for (const row of result.rows) {
    counts[String(row.plan_id)] = Number(row.count ?? 0);
  }
  return counts;
}

/**
 * One upsert for a subscriber, shared by both writers.
 *
 * `ON CONFLICT … DO UPDATE`, not INSERT OR REPLACE: this row is rewritten on
 * every lifecycle change (a suspend, a cancel, a renewal), and replace is
 * delete-and-reinsert — which would re-stamp `first_seen_at` and make a
 * status change read as a brand-new subscriber in the activity feed's
 * unseen count. Every column except the id and the ingest time is refreshed.
 */
function subscriberUpsert(sub: Subscriber) {
  return {
    sql: `INSERT INTO subscribers
            (id, plan_id, plan_name, email, status, next_billing_date,
             amount, currency, price_known, trial_ends_at, status_reason,
             outstanding_balance, overrides, created_at, raw, first_seen_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            plan_id             = excluded.plan_id,
            plan_name           = excluded.plan_name,
            email               = excluded.email,
            status              = excluded.status,
            next_billing_date   = excluded.next_billing_date,
            amount              = excluded.amount,
            currency            = excluded.currency,
            price_known         = excluded.price_known,
            trial_ends_at       = excluded.trial_ends_at,
            status_reason       = excluded.status_reason,
            outstanding_balance = excluded.outstanding_balance,
            overrides           = excluded.overrides,
            created_at          = excluded.created_at,
            raw                 = excluded.raw`,
    args: [
      sub.id,
      sub.planId,
      sub.planName,
      sub.email,
      sub.status,
      sub.nextBillingDate,
      // No price is written as 0 and '' rather than 0 USD: the row never
      // names a currency PayPal did not, even in a column nothing reads.
      sub.price?.amount ?? 0,
      sub.price?.currency ?? "",
      sub.price ? 1 : 0,
      sub.trialEndsAt ?? null,
      sub.statusReason ?? null,
      sub.outstandingBalance ?? 0,
      JSON.stringify(sub.overrides ?? {}),
      // Normalised for the same reason as paymentInsert's created_at: the
      // subscriber list, its position count and the customer MIN/MAX all
      // compare this column as TEXT (#862).
      toUtcIso(sub.createdAt),
      JSON.stringify(sub),
      // Ingest time, written once — the SET list above never touches it.
      nowIso(),
    ],
  };
}

/** Insert or update a subscriber record from a webhook event. */
export async function upsertSubscriber(sub: Subscriber): Promise<void> {
  const db = await getDb();
  await db.execute(subscriberUpsert(sub));
}

/**
 * Insert or update many subscribers in ONE transaction — the offline seeder,
 * which wrote them one round trip at a time.
 */
export async function upsertSubscribers(subs: Subscriber[]): Promise<void> {
  if (subs.length === 0) return;
  const db = await getDb();
  await db.batch(subs.map(subscriberUpsert), "write");
}

/** Set or clear a subscriber's trial window. */
export async function setSubscriberTrialEnd(
  id: string,
  trialEndsAt: string | null,
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE subscribers SET trial_ends_at = ? WHERE id = ?`,
    args: [trialEndsAt, id],
  });
}

/**
 * Record WHY a subscription is in its current status — the `reason` PayPal
 * requires on suspend and cancel and accepts on activate. Written on every
 * lifecycle transition, so `null` (activate with no reason) genuinely clears
 * a stale suspension note instead of leaving it to describe a status it no
 * longer explains.
 */
export async function setSubscriberStatusReason(
  id: string,
  statusReason: string | null,
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE subscribers SET status_reason = ? WHERE id = ?`,
    args: [statusReason, id],
  });
}

/**
 * Set the unpaid balance PayPal carries on a subscription — accrued when a
 * billing cycle fails, cleared (or reduced) by a capture of it.
 */
export async function setSubscriberOutstandingBalance(
  id: string,
  outstandingBalance: number,
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE subscribers SET outstanding_balance = ? WHERE id = ?`,
    args: [roundMinorUnits(outstandingBalance), id],
  });
}

/**
 * Replace a subscription's PATCH overrides. The whole set is written at once
 * because a patch is applied as a whole: the handler reads the stored set,
 * applies its operations in order, and writes the result.
 */
export async function setSubscriberOverrides(
  id: string,
  overrides: SubscriptionOverrides,
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE subscribers SET overrides = ? WHERE id = ?`,
    args: [JSON.stringify(overrides), id],
  });
}

/**
 * Apply a plan change (revise) to an existing subscriber. A null price is the
 * new plan's price going unstated, written the way the upsert writes it: the
 * previous plan's price would describe a plan the subscriber has left.
 */
export async function updateSubscriberPlan(
  id: string,
  plan: { planId: string; planName: string; price: Money | null },
): Promise<void> {
  const db = await getDb();
  await db.execute({
    sql: `UPDATE subscribers
          SET plan_id = ?, plan_name = ?, amount = ?, currency = ?,
              price_known = ?
          WHERE id = ?`,
    args: [
      plan.planId,
      plan.planName,
      plan.price?.amount ?? 0,
      plan.price?.currency ?? "",
      plan.price ? 1 : 0,
      id,
    ],
  });
}

/** Update the status (and optionally next billing date) of an existing subscriber. */
export async function updateSubscriberStatus(
  id: string,
  status: Subscriber["status"],
  nextBillingDate?: string,
): Promise<void> {
  const db = await getDb();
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

/**
 * The columns a subscription event reports for a subscriber PayPal Emulator already
 * stores. Every field is optional because events are sparse: an activation
 * with no last payment says nothing about the price, and a revise says
 * nothing about the status. The amount travels with its currency as one
 * field so neither can be written alone.
 */
export interface SubscriberEventUpdate {
  status?: Subscriber["status"];
  nextBillingDate?: string;
  planId?: string;
  planName?: string;
  email?: string;
  /**
   * Absent: the event says nothing about the price. Null: the event moved
   * the subscriber to a plan whose price nothing states (#881).
   */
  price?: Money | null;
}

/**
 * Write only the columns `update` names onto an existing subscriber. The
 * trial window, status reason, outstanding balance, overrides and creation
 * time are never touched here: no subscription event PayPal Emulator processes
 * reports them, and the full upsert's habit of clearing whatever the incoming
 * row lacked is what lost them (issue #840).
 */
export async function updateSubscriberFromEvent(
  id: string,
  update: SubscriberEventUpdate,
): Promise<void> {
  const columns: string[] = [];
  const args: Array<string | number> = [];
  const set = (column: string, value: string | number | undefined): void => {
    if (value === undefined) return;
    columns.push(`${column} = ?`);
    args.push(value);
  };
  set("status", update.status);
  set("next_billing_date", update.nextBillingDate);
  set("plan_id", update.planId);
  set("plan_name", update.planName);
  set("email", update.email);
  // A stated price makes a row priced from here on, including one stored
  // with none (#881). Null is written the way the upsert writes it, and an
  // event with no price at all leaves the three columns alone.
  if (update.price !== undefined) {
    set("amount", update.price?.amount ?? 0);
    set("currency", update.price?.currency ?? "");
    set("price_known", update.price ? 1 : 0);
  }
  if (columns.length === 0) return;
  const db = await getDb();
  await db.execute({
    sql: `UPDATE subscribers SET ${columns.join(", ")} WHERE id = ?`,
    args: [...args, id],
  });
}

// ─── Customers (SQL-side join of payments + subscribers) ─────────────────────
//
// A "customer" is an email that appears on a payment or a subscription.
// The join, pagination, and per-currency spend all happen in SQL (backed by
// idx_st_customer / idx_sub_email) so the Customers page never loads whole
// tables into memory. Payment counts span both kinds — an order and a
// reporting row are equally "something this customer paid".

export interface CustomerSummary {
  email: string;
  paymentCount: number;
  completedPaymentCount: number;
  activePlanNames: string[];
  /** COMPLETED payment totals per currency, largest first. */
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

/**
 * What a customer actually kept, per currency, as SQL: completed money in
 * full, partially refunded money net of the refund, and nothing for a row
 * that moved no money.
 *
 * Written once because the Customers list and one customer's profile
 * (getCustomerSummariesPage and getCustomerRecords below) have to answer the
 * same figure, and two copies of a money expression is how they came to
 * disagree with `spendByCurrency` in lib/paypal.ts about the case below.
 *
 * `MAX(..., 0)` is the decision recorded on #319: money a customer kept is
 * never negative, and a `refunded_amount` above its row's `amount` is a
 * pair the column permits. No code computes it (the emulator's refund
 * handlers cap at the remaining balance) and nothing enforces it either:
 * no CHECK on the column, and PARTIALLY_REFUNDED round-trips from older
 * PayPal Emulator versions, so a migrated database is a stored row this expression
 * has to answer for. The floor matters more than the row it fixes, because
 * these sums are grouped by currency: left negative, an over-refunded row
 * silently subtracts from a DIFFERENT payment's money in the same group, so
 * the figure is wrong about a payment nobody refunded. The same rule caps
 * the refund at its capture in getPaymentAggregates above, and together they
 * keep kept plus returned equal to the capture. `spendByCurrency` reaches
 * the same figure by skipping the row.
 */
const CUSTOMER_SPEND_SQL = `ROUND(COALESCE(SUM(CASE WHEN NOT (${LEDGER_SOURCE_SQL}) THEN NULL
                       WHEN amount > 0 AND status = 'COMPLETED' THEN amount
                       WHEN amount > 0 AND status = 'PARTIALLY_REFUNDED' THEN MAX(amount - refunded_amount, 0) END), 0), 2) AS spend`;

export async function countCustomers(): Promise<number> {
  const db = await getDb();
  const result = await db.execute(
    `${CUSTOMER_EMAILS_CTE} SELECT COUNT(DISTINCT email) AS count FROM people`,
  );
  return Number(result.rows[0]?.count ?? 0);
}

export async function getCustomerSummariesPage(
  limit: number,
  offset: number,
): Promise<CustomerSummary[]> {
  const db = await getDb();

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
      paymentCount: 0,
      completedPaymentCount: 0,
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
              COUNT(*) AS payments,
              COUNT(CASE WHEN ${LEDGER_SOURCE_SQL} AND amount > 0 AND status = 'COMPLETED' THEN 1 END) AS completed,
              ${CUSTOMER_SPEND_SQL}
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
    summary.paymentCount += Number(row.payments ?? 0);
    summary.completedPaymentCount += Number(row.completed ?? 0);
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

/** One customer's records: capped lists, uncapped figures. */
export interface CustomerRecords {
  /** Newest first, at most `limit` rows. */
  payments: StoredPayment[];
  /** Newest first, capped the same way. */
  subscribers: Subscriber[];
  /** COMPLETED spend per currency, largest first. */
  spend: CustomerSpend[];
  totals: CustomerTotals;
  /** Earliest activity across both tables, null when the email is unknown. */
  firstSeen: string | null;
}

/**
 * One customer's recent payments and subscriptions, newest first, plus the
 * figures their profile displays.
 *
 * Both lists stop at `limit`; every count and total beside them is an
 * aggregate over ALL of that customer's rows. That split is the Payments
 * page's (a page of rows, getPaymentAggregates() for the numbers) and it is
 * what lets the profile cap the read without lying about the history —
 * "first seen" especially, which is the OLDEST row and therefore the one a
 * newest-first cap drops first.
 *
 * Spend counts what the customer actually kept, from the one expression the
 * Customers list reads too: {@link CUSTOMER_SPEND_SQL}, which is also where
 * the over-refunded row's floor is written down.
 */
export async function getCustomerRecords(
  email: string,
  limit: number = CUSTOMER_HISTORY_LIMIT,
): Promise<CustomerRecords> {
  const db = await getDb();
  const [paymentResult, totalsResult, subscribers] = await Promise.all([
    db.execute({
      sql: `SELECT ${PAYMENT_COLUMNS} FROM synced_transactions
            WHERE customer = ? ORDER BY created_at DESC, row_key DESC LIMIT ?`,
      args: [email, limit],
    }),
    db.execute({
      sql: `SELECT currency,
              COUNT(*) AS payments,
              COUNT(CASE WHEN ${LEDGER_SOURCE_SQL} AND amount > 0 AND status = 'COMPLETED' THEN 1 END) AS completed,
              ${CUSTOMER_SPEND_SQL},
              MIN(created_at) AS first_seen
            FROM synced_transactions WHERE customer = ?
            GROUP BY currency`,
      args: [email],
    }),
    getSubscribersByEmail(email, limit),
  ]);

  const spend: CustomerSpend[] = [];
  let payments = 0;
  let completedPayments = 0;
  let firstSeen = subscribers.firstSeen;
  for (const row of totalsResult.rows) {
    const completed = Number(row.completed ?? 0);
    const total = Number(row.spend ?? 0);
    payments += Number(row.payments ?? 0);
    completedPayments += completed;
    // A currency the customer only ever had refunded in contributes no
    // spend row, exactly as the Customers list treats it.
    if (total > 0)
      spend.push({ currency: String(row.currency), total, completed });
    const seen = row.first_seen == null ? null : String(row.first_seen);
    if (seen !== null && (firstSeen === null || seen < firstSeen)) {
      firstSeen = seen;
    }
  }
  spend.sort((a, b) => b.total - a.total);

  return {
    payments: paymentResult.rows.map(rowToPayment),
    subscribers: subscribers.subscribers,
    spend,
    totals: {
      payments,
      completedPayments,
      subscriptions: subscribers.total,
      activeSubscriptions: subscribers.active,
    },
    firstSeen,
  };
}

// ─── Sync run history ─────────────────────────────────────────────────────────

/**
 * What one sync run wrote, plus what it DROPPED.
 *
 * `removed` is not a data type: it is the number of stored payment rows the
 * run deleted and did not write back. A sync replaces every REPORTING row in
 * the payments table, so narrowing the sync window silently discards
 * everything outside it — the run history is where that has to be visible.
 * An observation the run superseded is not counted there (see
 * {@link replacePayments}): the same payment got a better record, so it is
 * not a loss.
 */
export type SyncRunCounts = Partial<Record<SyncDataType | "removed", number>>;

export interface SyncRun {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  success: boolean;
  error: string | null;
  counts: SyncRunCounts;
  kind: "sync" | "mock_load";
  /** Who started it: see SYNC_TRIGGERS. */
  trigger: SyncTrigger;
}

export async function addSyncRun(run: SyncRun): Promise<void> {
  const db = await getDb();
  // A plain INSERT: run ids are minted unique (mintSyncRunId), so a clash is
  // a bug to hear about, not a row to overwrite. INSERT OR REPLACE is how two
  // runs started in the same millisecond used to collapse into one (#334).
  await db.execute({
    sql: `INSERT INTO sync_runs
            (id, started_at, finished_at, success, error, counts, kind, trigger)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      run.id,
      run.startedAt,
      run.finishedAt,
      run.success ? 1 : 0,
      run.error,
      JSON.stringify(run.counts),
      run.kind,
      run.trigger,
    ],
  });
}

/**
 * A sync run id no other run can share. `Date.now()` alone gave two runs in
 * the same millisecond (two tabs, or a click racing the MCP `sync` tool) the
 * same id, and the history kept one of them. The millisecond stays at the
 * front so ids still read in start order.
 */
export function mintSyncRunId(prefix: "run" | "seed"): string {
  return `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}`;
}

/**
 * The run history, newest first. Two runs can now share a `started_at` (the
 * same millisecond, kept as two rows since mintSyncRunId), and SQLite gives
 * tied rows no order of its own, so the later insert breaks the tie: the
 * run recorded last reads as the newest.
 */
export async function getSyncRuns(limit = 50): Promise<SyncRun[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT * FROM sync_runs ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    args: [limit],
  });
  return result.rows.map((row): SyncRun => ({
    id: String(row.id),
    startedAt: String(row.started_at),
    finishedAt: row.finished_at ? String(row.finished_at) : null,
    success: Number(row.success) === 1,
    error: row.error ? String(row.error) : null,
    counts: parseJson<SyncRunCounts>(row.counts, {}),
    kind: parseEnum(row.kind, ["sync", "mock_load"] as const, "sync"),
    trigger: parseEnum(row.trigger, SYNC_TRIGGERS, "manual"),
  }));
}

/**
 * Every run ever recorded, counted in SQL. Sync History used to derive its
 * "Total syncs · All time" from `getSyncRuns(100).length` — the newest
 * hundred rows, which stops being the total on the hundred-and-first run.
 * Nothing prunes `sync_runs`, so this COUNT genuinely is all time.
 */
export async function getSyncRunTotals(): Promise<{
  total: number;
  succeeded: number;
  failed: number;
}> {
  const db = await getDb();
  const result = await db.execute(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END), 0) AS succeeded
     FROM sync_runs`,
  );
  const row = result.rows[0];
  const total = Number(row?.total ?? 0);
  const succeeded = Number(row?.succeeded ?? 0);
  return { total, succeeded, failed: total - succeeded };
}

// ─── Reset this environment ────────────────────────────────────────────────

/**
 * Reset the CURRENT environment's data — one transaction wiping every table its
 * database file owns, returning it to first-boot state: synced data,
 * subscribers, sync timestamps, received webhook events, sync history,
 * disputes, shipment trackers, saved payment methods, recorded API requests,
 * recorded journeys, workflow runs and health history. Backs the Settings
 * "Reset all data" button, the reset control route and the MCP `reset_data`
 * tool. Saved workflow DEFINITIONS are files beside state.json that every
 * environment shares (lib/workflow-store.ts), so they are left intact the
 * way the shared settings are.
 *
 * Scoped to one environment by design (getDb resolves the active file), so
 * resetting offline never touches sandbox subscribers and vice versa. Shared
 * settings in state.json (sync window, data source) are left intact. An
 * offline reset is put back on the sample dataset (or deliberately left
 * empty) by its CALLER, before the
 * dashboard revalidates (resetAllData in app/actions/reset.ts) — not by the
 * next page load, which would render against the empty store it is racing;
 * a real environment returns to the never-synced state.
 *
 * What it deletes outright rather than emptying is a file nothing can open
 * any more: a `live.db` left by a PayPal Emulator that still had live mode, and a
 * `sandbox.<profileId>.db` whose profile has been deleted. Neither has tables
 * this PayPal Emulator will ever query, and leaving rows behind a button labelled
 * "delete everything" is the one outcome this reset must not have. Runs
 * whichever environment is active, because the leftovers belong to none of
 * them. The files of profiles that still EXIST are untouched — that is the
 * per-environment scoping above, not an oversight. So is every sandbox file
 * when state.json cannot say which profiles exist: the sweep then refuses to
 * guess and says so (removeOrphanedEnvDbs in lib/db.ts).
 *
 * Before anything is deleted, `backupEnvDb` writes a copy of the file to
 * `<file>.<stamp>.bak` in the data directory and keeps that file's two newest
 * (#1258); a failed copy throws and nothing is deleted. The tables come from
 * `RESET_TABLES` (lib/data-reset.ts), the list every surface describing the
 * reset reads, so the Settings card cannot under-list it again (#924).
 *
 * Returns the environment it emptied, the backup's basename (null when the
 * store held nothing to copy) and the orphaned files it swept, for the
 * control route, the MCP tool and the card to report.
 */
export async function resetAllPayPalEmulatorData(
  options: { seed?: ResetSeed } = {},
): Promise<{
  env: DbEnv;
  backup: string | null;
  removedFiles: string[];
}> {
  // Resolved once, so the file backed up is the file emptied.
  const env = currentDbEnv();
  const backup = await backupEnvDb(env);
  const db = await getDbForEnv(env);
  // An offline reset stores or clears the "keep it empty" choice in the SAME
  // transaction as the deletes: written afterwards, an ensureOfflineSeed()
  // landing in between (the app under test, a render, the boot) saw an empty
  // store with no choice recorded and reseeded it.
  const seedChoice: InStatement[] =
    env !== "offline"
      ? []
      : options.seed === "none"
        ? [
            {
              sql: `INSERT INTO paypal_emulator_config (key, value) VALUES (?, ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
              args: [OFFLINE_SEED_DECLINED_KEY, nowIso()],
            },
          ]
        : [
            {
              sql: `DELETE FROM paypal_emulator_config WHERE key = ?`,
              args: [OFFLINE_SEED_DECLINED_KEY],
            },
          ];
  await db.batch(
    [
      ...Object.keys(RESET_TABLES).map((table) => `DELETE FROM ${table}`),
      // The handler's certificate fetch is a fact about the deliveries this
      // just deleted, so it goes with them (#1268): left behind, it would
      // tick the first-session card's verify row on an empty store.
      {
        sql: `DELETE FROM paypal_emulator_config WHERE key = ?`,
        args: [WEBHOOK_CERT_FETCHED_KEY],
      },
      ...seedChoice,
    ],
    "write",
  );
  const removedFiles = await removeOrphanedEnvDbs();
  if (removedFiles.length) {
    console.info(
      `[paypal-emulator] Reset also deleted ${removedFiles.join(", ")} from the data ` +
        "directory: no mode and no stored profile can read those files.",
    );
  }
  return { env, backup, removedFiles };
}
