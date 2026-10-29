/**
 * PayPal Emulator's row key for a Transaction Search reporting row.
 *
 * ── Why transaction_id is not enough ────────────────────────────────────────
 *
 * PayPal's Transaction Search reference (GET /v1/reporting/transactions) says
 * it outright, on the `transaction_id` search parameter: "A transaction ID is
 * not unique in the reporting system. The response can list two transactions
 * with the same ID. One transaction can be balance affecting while the other
 * is non-balance affecting." And each row carries its own
 * `transaction_event_code` — "a five-digit transaction event code that
 * classifies the transaction type based on money movement and debit or
 * credit". A row is therefore a record of an EVENT, and `transaction_id`
 * names the transaction the event belongs to, not the row.
 *
 * PayPal Emulator used to make `transaction_id` the primary key anyway. Any two rows
 * sharing one — a case PayPal documents as ordinary — silently replaced each
 * other: reporting data disappeared and the dashboard's totals were wrong
 * with no sign anything had been dropped.
 *
 * ── The identity: immutable fields only ─────────────────────────────────────
 *
 * The row key is derived from the reporting fields PayPal documents as fixed
 * properties of the row, and from nothing else:
 *
 *   transaction_id · transaction_event_code · transaction_initiation_date ·
 *   paypal_reference_id_type · paypal_reference_id
 *
 * `transaction_initiation_date` is "the date and time when work on a
 * transaction began"; `paypal_reference_id` is "PayPal exclusive. Cannot be
 * altered." Neither moves once the row exists.
 *
 * DELIBERATELY EXCLUDED is everything PayPal can restate later:
 *
 *   - `transaction_updated_date` — documented as "the date and time when the
 *     transaction was LAST CHANGED". It moves every time the transaction
 *     changes, which is precisely when the key must not.
 *   - `transaction_status`, the amounts, the fee, the payer.
 *
 * That is what makes an update an UPDATE: a row reported PENDING today and
 * COMPLETED tomorrow — with a new updated date, a settled fee and a payer
 * PayPal has since filled in — lands on the key it already had, so the next
 * sync rewrites the row in place and its `/dashboard/payments/<key>` URL
 * keeps working.
 *
 * ── Reconciling rows the immutable fields cannot separate ───────────────────
 *
 * Those five fields are every identifying field PayPal publishes. If two rows
 * agree on all five, nothing documented tells them apart — and keying on what
 * is left (the mutable facts) would give up the stability above. So
 * withRowKeys() reconciles a response in two deterministic passes:
 *
 *   1. Drop EXACT duplicates. Transaction Search paging can return the same
 *      row on two pages when the account's data shifts mid-fetch, and a row
 *      indistinguishable from one already seen carries no extra fact. A row
 *      mapped from a real response is compared by its ENTIRE source record
 *      (`sourceFingerprint` — every field PayPal sent, mapped or not), so two
 *      rows differing only in a field PayPal Emulator does not display still count as
 *      distinct; a row authored without one (samples, fixtures) falls back to
 *      its mapped fields, mutable ones included.
 *   2. Give the 2nd, 3rd, … surviving row that shares a base key an
 *      occurrence suffix (`~2`, `~3`), in the order PayPal returned them.
 *
 * So rows that differ in anything PayPal reported are never merged, exact
 * repeats never inflate the mirror, and a response replayed unchanged
 * produces byte-identical keys.
 *
 * Two honest limits, neither of which trades away the guarantees above:
 *
 *   - If two rows are identical in all five immutable fields and PayPal
 *     returns them in the opposite order next time, their two keys swap.
 *     Nothing immutable distinguishes them, so the swap is invisible except
 *     in the mutable facts each row carries.
 *   - If a paging overlap returns one row twice AND it changed between the
 *     two page fetches, the copies are not exact duplicates and are stored as
 *     two rows. The next sync, which returns it once, heals that. Choosing
 *     the other way round would mean silently discarding rows that might be
 *     genuinely distinct — the very bug this module exists to prevent.
 *
 * ── Shape ───────────────────────────────────────────────────────────────────
 *
 *   <transaction_id>~<event_code>~<hash>[~<n>]
 *                                    e.g. 7AB12345CD6789012~T0006~1f3a…
 *
 * Readable (the transaction id and event code are right there when you are
 * staring at a URL or a log line), URL-safe (`~` is an RFC 3986 unreserved
 * character, so it never needs escaping), bounded in length, and visibly NOT a
 * PayPal id — nobody will paste a row key into a PayPal API call by mistake.
 * The `~<n>` tail appears only on a collision, so an ordinary row's key is a
 * pure function of that row alone and cannot be disturbed by its neighbours.
 *
 * ── Raw dates in the key, UTC dates in the row ──────────────────────────────
 *
 * `transaction_initiation_date` is reported "in the time zone of the
 * account", so one instant reaches PayPal Emulator as `…T10:00:00+05:30` from one
 * account and `…T04:30:00Z` from another. Rows are STORED normalised to UTC
 * (toUtcIso below) because the store orders and date-filters them
 * lexicographically — but the key tuple hashes the RAW string PayPal sent,
 * so no row key (and no saved `/dashboard/payments/<key>` link) moves
 * because PayPal Emulator started normalising. The two travel together:
 * `UnkeyedTransaction.initiationDateRaw` carries the raw string beside the
 * normalised `createdAt`.
 *
 * An Orders v2 order needs none of this: its id is a unique PayPal resource
 * id, so its row key is simply that id (see orderRowKey).
 */

import type { PaymentTransaction } from "@/types";

/** Separator between the readable parts of a row key. */
const PART = "~";

/** Separator inside the hashed tuple — a control char no PayPal field holds. */
const FIELD = "\u001f";

/** Stand-in for a discriminator PayPal did not report on this row. */
const ABSENT = "NA";

/**
 * A timestamp as the store keeps it: UTC, ISO 8601, milliseconds always
 * present (`2026-08-01T10:00:00.000Z`). Every `created_at` writer in
 * lib/sync-store.ts applies it: payments, subscribers and plans (#862),
 * products and webhook endpoints (#911). TIMESTAMP_TABLES in lib/db.ts lists
 * the tables whose older rows ensureSchema rewrites into this form.
 *
 * Transaction Search reports `transaction_initiation_date` "in the time zone
 * of the account", and the store orders by and date-filters on that column as
 * TEXT — so `2026-08-01T10:00:00+05:30` would sort after a later UTC instant
 * and fall outside a range it belongs to. One fixed-width UTC form makes the
 * string comparison agree with the instant it represents; the constant width
 * matters too, because `…:59Z` and `…:59.999Z` do not compare as their
 * instants would.
 *
 * Anything Date cannot parse is passed through untouched: a value PayPal sent
 * is better shown as-is than replaced by "Invalid Date".
 */
export function toUtcIso(value: string): string {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? value : new Date(ms).toISOString();
}

/**
 * The immutable fields that identify a Transaction Search row. Every one is a
 * documented field of `transaction_info` that PayPal does not restate once
 * the row exists — see the module comment for why the mutable ones are out.
 */
export interface TransactionIdentity {
  /** `transaction_info.transaction_id` — PayPal's own id, not unique alone. */
  transactionId: string;
  /**
   * `transaction_info.transaction_event_code` — the five-digit code
   * classifying what this row records (T0006 Express Checkout payment,
   * T0107 Payment fee, T1107 Payment refund, …).
   */
  eventCode?: string;
  /**
   * `transaction_info.transaction_initiation_date`, RAW — exactly the string
   * PayPal sent, offset and all. Normalising it here would move every
   * existing row key; see the module comment.
   */
  initiationDate?: string;
  /** `transaction_info.paypal_reference_id` — "Cannot be altered." */
  referenceId?: string;
  /** `transaction_info.paypal_reference_id_type` — ODR / TXN / SUB / PAP. */
  referenceType?: string;
}

/**
 * FNV-1a, 32-bit. Hand-rolled rather than node:crypto because this module is
 * imported from client components too, and a hash used only to disambiguate a
 * handful of rows that share a transaction id needs no cryptographic strength.
 * Math.imul keeps the multiply in 32-bit integer space in every JS engine, so
 * the value is stable across runtimes and across PayPal Emulator versions.
 */
function fnv1a(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

const FNV_OFFSET_BASIS = 0x811c9dc5;

/** Two independently-seeded FNV-1a passes → 64 bits, as 16 hex characters. */
function hash64(input: string): string {
  const lo = fnv1a(input, FNV_OFFSET_BASIS);
  const hi = fnv1a(input, (FNV_OFFSET_BASIS ^ 0x9e3779b9) >>> 0);
  return hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(8, "0");
}

/**
 * Keep a value URL-safe and readable in the visible part of a key. Anything
 * outside the unreserved set collapses to "-"; the hash still covers the raw
 * value, so two ids that sanitize alike keep distinct keys.
 */
function slug(value: string, fallback: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 32);
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * The row key for a reporting row.
 *
 * `occurrence` counts from 1 and is only ever above it when an earlier row in
 * the SAME response already claimed this identity; withRowKeys() is what
 * works that out. Callers with a single row can ignore it — occurrence 1
 * produces no suffix, so the key depends on that row's immutable fields and
 * nothing else.
 */
export function transactionRowKey(
  identity: TransactionIdentity,
  occurrence = 1,
): string {
  const tuple = [
    identity.transactionId,
    identity.eventCode,
    identity.initiationDate,
    identity.referenceType,
    identity.referenceId,
  ]
    .map((part) => part ?? "")
    .join(FIELD);

  const base = [
    slug(identity.transactionId, "UNKNOWN"),
    slug(identity.eventCode ?? "", ABSENT),
    hash64(tuple),
  ].join(PART);

  return occurrence > 1 ? `${base}${PART}${occurrence}` : base;
}

/**
 * An Orders v2 order's row key: its own id. Orders v2 ids identify a single
 * resource, so there is nothing to disambiguate — and keeping the id as the
 * key means emulator-created orders keep the URLs they have always had.
 */
export function orderRowKey(orderId: string): string {
  return orderId;
}

/**
 * The identity fields, pulled off a mapped reporting row.
 *
 * `initiationDateRaw` is the un-normalised `transaction_initiation_date` when
 * the caller has it; `createdAt` is the normalised form the row is stored
 * with, and only stands in for rows authored without a raw one (samples,
 * fixtures — already UTC, so the two agree).
 */
function identityOf(
  transaction: Omit<PaymentTransaction, "id">,
  initiationDateRaw?: string,
): TransactionIdentity {
  return {
    transactionId: transaction.transactionId,
    eventCode: transaction.eventCode,
    // transaction_initiation_date, raw; updatedAt is deliberately absent —
    // it is the field PayPal restates on every change.
    initiationDate: initiationDateRaw ?? transaction.createdAt,
    referenceId: transaction.paypalReferenceId,
    referenceType: transaction.paypalReferenceType,
  };
}

/**
 * Fallback duplicate test for a row authored WITHOUT a source record —
 * sample data and test fixtures, which exist only in mapped form: everything
 * the mapped row says, in a fixed order, mutable facts included. A row
 * mapped from a real response carries a `sourceFingerprint` covering every
 * field PayPal sent instead, so a response row is never mistaken for a
 * repeat merely because PayPal Emulator maps the same subset of its fields.
 */
function fingerprintOf(transaction: Omit<PaymentTransaction, "id">): string {
  return JSON.stringify([
    transaction.transactionId,
    transaction.eventCode,
    transaction.status,
    transaction.amount,
    transaction.currency,
    transaction.fee ?? null,
    transaction.refundedAmount ?? null,
    transaction.paypalReferenceId ?? null,
    transaction.paypalReferenceType ?? null,
    transaction.customer,
    transaction.customerName ?? null,
    transaction.createdAt,
    transaction.updatedAt ?? null,
  ]);
}

/**
 * A mapped reporting row awaiting its key, plus — when it was mapped from a
 * real API response — a fingerprint of the COMPLETE source record.
 */
export interface UnkeyedTransaction extends Omit<PaymentTransaction, "id"> {
  /**
   * The source record this row was mapped from (the whole
   * `transaction_details` entry), serialized. When present, exact-duplicate
   * detection compares THIS, so a paging repeat is judged on every field
   * PayPal sent — never on just the subset PayPal Emulator maps. Consumed here and
   * stripped from the keyed row; it must not reach storage.
   */
  sourceFingerprint?: string;
  /**
   * `transaction_info.transaction_initiation_date` exactly as PayPal sent it,
   * when `createdAt` holds the UTC-normalised form. The key tuple hashes
   * THIS, so normalising the stored value moves no row key. Consumed here
   * and stripped from the keyed row; it must not reach storage.
   */
  initiationDateRaw?: string;
}

/**
 * Key a whole Transaction Search response — THE supported way to mint
 * reporting-row ids.
 *
 * Runs the two reconciliation passes described at the top of this file: exact
 * duplicates are dropped, then rows that still share an identity are given
 * occurrence suffixes in the order PayPal returned them. Pure: the same input
 * always yields the same output, which is what makes a repeated sync
 * idempotent.
 *
 * Pass the ENTIRE response, not one page at a time — occurrence numbering has
 * to see every row to be consistent.
 */
export function withRowKeys(
  transactions: UnkeyedTransaction[],
): PaymentTransaction[] {
  const seenFingerprints = new Set<string>();
  const occurrences = new Map<string, number>();
  const keyed: PaymentTransaction[] = [];

  for (const {
    sourceFingerprint,
    initiationDateRaw,
    ...transaction
  } of transactions) {
    // Pass 1 — an exact repeat of a row already taken carries no new fact.
    // The full source record decides what counts as one when it is available.
    const fingerprint = sourceFingerprint ?? fingerprintOf(transaction);
    if (seenFingerprints.has(fingerprint)) continue;
    seenFingerprints.add(fingerprint);

    // Pass 2 — same identity, different facts: a row of its own.
    const identity = identityOf(transaction, initiationDateRaw);
    const base = transactionRowKey(identity);
    const occurrence = (occurrences.get(base) ?? 0) + 1;
    occurrences.set(base, occurrence);

    keyed.push({ ...transaction, id: transactionRowKey(identity, occurrence) });
  }

  return keyed;
}

/**
 * Key ONE reporting row — a convenience for fixtures and sample data, where
 * rows are declared individually. Equivalent to withRowKeys([row])[0], so a
 * row keyed this way is always the first occurrence of its identity. Anything
 * mapping a real API response must use withRowKeys() instead, so occurrence
 * numbering sees the whole set.
 */
export function withRowKey(
  transaction: UnkeyedTransaction,
): PaymentTransaction {
  const [keyed] = withRowKeys([transaction]);
  // withRowKeys only ever drops a row that repeats an earlier one, and a
  // single row has nothing earlier to repeat — so one row in is one row out.
  if (!keyed) {
    throw new Error("withRowKey: withRowKeys returned no row for one row");
  }
  return keyed;
}
