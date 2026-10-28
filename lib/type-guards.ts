/**
 * The one record guard PayPal Emulator shares between its client and server code.
 *
 * A parsed JSON value is `unknown` until something proves it can be indexed:
 * a draft body in the API Explorer form, a request body in an emulator
 * handler. Neither side may import the other for it. lib/explorer is bundled
 * into the browser, and lib/emulator/wire.ts imports the `server-only`
 * lib/env, so the guard lives here, where both can reach it. Two copies of a
 * narrowing guard is how two files start disagreeing about what an object
 * is.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
