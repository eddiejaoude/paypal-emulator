/**
 * The current instant, in the only format PayPal Emulator ever stores or sends.
 *
 * Every timestamp on the wire and in SQLite is an ISO-8601 string in UTC, so
 * minting one is written down once rather than as `new Date().toISOString()`
 * inline — the emulator's handlers already read that way, and the stores, the
 * server actions and the webhook engine now do too. One helper also means one
 * place to stand if a test ever needs to control the clock.
 *
 * A zero-import leaf, deliberately: this is called from lib/emulator/wire.ts's
 * dependencies as well as its dependents (lib/credential-profiles.ts is
 * reached from lib/env.ts, which wire.ts imports), so a helper living in any
 * module with imports of its own would be a cycle waiting to happen. No
 * `import "server-only"` either — it holds no state and reads no environment,
 * so a client component may call it.
 */
export function nowIso(): string {
  return new Date().toISOString();
}
