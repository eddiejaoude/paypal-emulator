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
 * with one measured exception: Invoicing v2's `detail.currency_code` 400
 * rule passes its own case-insensitive `INVOICE_CURRENCY_CODE`
 * (lib/emulator/handlers/invoicing.ts), because sandbox was measured
 * accepting lower case there (PR #259, #265), and it will not follow a
 * change made here. No `g` flag, so the instance is stateless and safe to
 * share.
 */
export const CURRENCY_CODE = /^[A-Z]{3}$/;

/**
 * A three-letter upper-case currency code. Not a supported-currency list:
 * PayPal's own `currency_code` schema is three characters and nothing more,
 * the set differs per API and per account, and refusing a code PayPal accepts
 * would be worse than forwarding one it rejects with its own message.
 */
export function isCurrencyCode(value: unknown): boolean {
  return typeof value === "string" && CURRENCY_CODE.test(value);
}
