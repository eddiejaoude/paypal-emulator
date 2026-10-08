/**
 * Money arithmetic and vocabulary shared by the dashboard, the Server Actions,
 * the emulator, the MCP tools and the catalog.
 *
 * Amounts are stored as REAL, so any sum or difference of them is binary
 * floating point: 149.99 + 89.00 + 59.00 lands a fraction of a cent off. Every
 * figure computed in JS is therefore rounded back to the currency's minor
 * units before anyone stores, compares or publishes it.
 *
 * This is a floor, not a fix for the representation: storing minor units as
 * INTEGER is the real answer, and it is a migration of every amount column
 * and every writer. What this guarantees is narrower and worth having on its
 * own: no unrounded float reaches a caller.
 *
 * Deliberately free of imports, so a module on either side of the
 * server/client boundary (the emulator's wire builders included) can use it
 * without pulling in the store, and so can the pure MCP modules, whose lint
 * rule allows it as a leaf (eslint.config.mjs).
 */

/**
 * Round a money figure to two decimal places: the minor units of every
 * currency Studio handles.
 *
 * The one place that knowledge lives (#526), so a caller can never publish
 * `189.99999999999997`.
 */
export function roundMinorUnits(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * ISO-4217 as PayPal wants it: three upper-case letters.
 *
 * The one declaration of what Studio accepts as a currency code (#545). The
 * Server Actions, the emulator's 400 rules (and the 422 find-eligible-methods
 * answers, #619), the MCP tools (which also advertise it as a JSON Schema
 * `pattern`), the Transaction Search filters and the catalog all test
 * against this instance, so a change to the rule lands everywhere at once,
 * with the measured exceptions that pass CURRENCY_CODE_ANY_CASE below
 * instead. No `g` flag, so the instance is stateless and safe to share.
 */
export const CURRENCY_CODE = /^[A-Z]{3}$/;

/**
 * Three letters in either case: the 400 rule for the PayPal fields sandbox
 * was measured taking a lower-case code on, and nowhere else.
 *
 *   - Invoicing v2 `detail.currency_code`: 201 to `"usd"` (PR #259, #265).
 *   - Orders v2 `amount`, `amount.breakdown.*`, `items[].unit_amount` and
 *     `items[].tax`: 201 to `"usd"` and `"Usd"`, on create and on a patched
 *     amount, every one read back upper-cased (#741, 2026-10-02).
 *
 * Subscriptions v1 answers `"usd"` INVALID_PARAMETER_VALUE (#228), and an
 * Orders v2 `shipping.options[].amount` answers it 422 (#741, #799), so case is a
 * rule per field, never a global one. A digit, a symbol or a blank stays
 * refused everywhere.
 */
export const CURRENCY_CODE_ANY_CASE = /^[A-Za-z]{3}$/;

/**
 * A three-letter upper-case currency code. Not a supported-currency list:
 * PayPal's own `currency_code` schema is three characters and nothing more,
 * the set differs per API and per account, and refusing a code PayPal accepts
 * would be worse than forwarding one it rejects with its own message.
 */
export function isCurrencyCode(value: unknown): value is string {
  return typeof value === "string" && CURRENCY_CODE.test(value);
}

/** An amount and its currency, which never travel apart. */
export interface Money {
  amount: number;
  currency: string;
}

/**
 * A PayPal money object as the wire carries it:
 * `{ "value": "9.99", "currency_code": "EUR" }`. Unvalidated, because a
 * delivered body or an API answer reaches its reader as parsed JSON, so
 * either half may be missing or of the wrong type.
 */
export interface WireMoney {
  value?: unknown;
  currency_code?: unknown;
}

/**
 * The money a wire object states, or null when either half is missing or
 * unreadable. The value must be text holding a finite number and the
 * currency a code {@link isCurrencyCode} accepts: a `currency_code` with no
 * `value` is not zero of that currency, and a value with no currency is not
 * USD.
 */
export function parseWireMoney(money: WireMoney | undefined): Money | null {
  const currency = money?.currency_code;
  if (typeof money?.value !== "string" || !isCurrencyCode(currency)) {
    return null;
  }
  const amount = Number.parseFloat(money.value);
  if (!Number.isFinite(amount)) return null;
  return { amount, currency };
}
