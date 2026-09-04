/**
 * Transaction Search filters — the three PayPal-side ones Studio can send
 * with a sync, and the vocabulary the Payments filter offers for them.
 *
 * https://developer.paypal.com/docs/api/transaction-search/v1/#search_get
 *
 *   transaction_status    D · P · S · V — PayPal's four status codes
 *   transaction_type      a five-digit transaction EVENT code (T0006, …)
 *   transaction_currency  a three-character ISO-4217 code
 *
 * These narrow what PayPal RETURNS, so they belong to the sync rather than to
 * the table: a row filtered out here is a row Studio never stores. That is
 * the whole point of sending them — a 31-day window of a busy sandbox is
 * 10,000 rows, and "only the denials, in EUR" is a question PayPal can answer
 * far more cheaply than the dashboard can.
 *
 * Client-safe and dependency-free: the filter form (a client component), the
 * sync action and the API client all read the same vocabulary, so a status
 * code offered on screen is one the fetcher will actually send.
 */

/** The filters, as they travel between the form, the store and the fetcher. */
export interface TransactionSearchFilters {
  /** PayPal transaction status code — D, P, S or V. */
  status?: string;
  /** PayPal transaction event code — T0006, T0107, T1107, … */
  type?: string;
  /** ISO-4217 currency code, upper case. */
  currency?: string;
}

/** An option a `<select>` offers, with the code PayPal expects. */
export interface FilterOption {
  value: string;
  label: string;
}

/**
 * PayPal's four transaction status codes, in the order its own table lists
 * them, with that table's descriptions condensed to a label.
 */
export const TRANSACTION_STATUS_OPTIONS: readonly FilterOption[] = [
  { value: "D", label: "D — Denied" },
  { value: "P", label: "P — Pending" },
  { value: "S", label: "S — Successful" },
  { value: "V", label: "V — Reversed" },
];

/**
 * Transaction event codes worth a dropdown: the ones Studio's own data
 * carries and the ones a checkout integration meets first. PayPal publishes
 * ~150 of them, so this is a shortlist, not the list — anything else is typed
 * in, which is why the control is a combo of a select and a text field.
 *
 * https://developer.paypal.com/docs/transaction-search/transaction-event-codes/
 */
export const TRANSACTION_TYPE_OPTIONS: readonly FilterOption[] = [
  { value: "T0006", label: "T0006 — Express Checkout payment" },
  { value: "T0007", label: "T0007 — Website Payments Standard payment" },
  { value: "T0002", label: "T0002 — Subscription payment" },
  { value: "T0107", label: "T0107 — Payment fee" },
  { value: "T1106", label: "T1106 — Payment reversal" },
  { value: "T1107", label: "T1107 — Payment refund" },
  { value: "T1201", label: "T1201 — Chargeback" },
];

/** The status codes PayPal documents, for validation. */
const STATUS_CODES: Record<string, true> = {
  D: true,
  P: true,
  S: true,
  V: true,
};

/** `T` followed by four digits — PayPal's transaction event code shape. */
const EVENT_CODE = /^T[0-9]{4}$/;

/** Three ASCII letters — an ISO-4217 code, as PayPal wants it: upper case. */
const CURRENCY_CODE = /^[A-Z]{3}$/;

/**
 * Normalise one filter set: upper-cased, trimmed, and with anything PayPal
 * would refuse dropped rather than forwarded. A stored filter that has gone
 * stale (a currency typed before this validation existed) must not turn every
 * later sync into a 400.
 */
export function parseTransactionFilters(input: {
  status?: string | null;
  type?: string | null;
  currency?: string | null;
}): TransactionSearchFilters {
  const filters: TransactionSearchFilters = {};

  const status = (input.status ?? "").trim().toUpperCase();
  if (STATUS_CODES[status]) filters.status = status;

  const type = (input.type ?? "").trim().toUpperCase();
  if (EVENT_CODE.test(type)) filters.type = type;

  const currency = (input.currency ?? "").trim().toUpperCase();
  if (CURRENCY_CODE.test(currency)) filters.currency = currency;

  return filters;
}

/** True when no PayPal-side filter is set — i.e. the sync fetches everything. */
export function noTransactionFilters(
  filters: TransactionSearchFilters,
): boolean {
  return !filters.status && !filters.type && !filters.currency;
}

/**
 * The filters in words, for the line that tells the developer what the next
 * sync will ask PayPal for: "status S · type T0006 · currency EUR", or the
 * "no filters" phrasing when there are none.
 */
export function describeTransactionFilters(
  filters: TransactionSearchFilters,
): string {
  const parts: string[] = [];
  if (filters.status) parts.push(`status ${filters.status}`);
  if (filters.type) parts.push(`type ${filters.type}`);
  if (filters.currency) parts.push(`currency ${filters.currency}`);
  return parts.length > 0 ? parts.join(" · ") : "no PayPal-side filters";
}
