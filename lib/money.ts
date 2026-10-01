/**
 * Money arithmetic shared by the dashboard, the Server Actions and the
 * emulator.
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
 * without pulling in the store.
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
