/**
 * Environment flags — the zero-import leaf that lib/env.ts and lib/state-store.ts
 * both read, so the credential / offline / data-dir logic the two "must agree"
 * on lives in exactly ONE place instead of being copied between them.
 *
 * Deliberately importless (only node built-ins): lib/db.ts imports state-store
 * to decide which file to open and lib/env.ts imports state-store too, so a
 * shared leaf both sit under must never reach back into either — that would be
 * a cycle. No `import "server-only"` for the same reason: state-store already
 * carries the fence, and pulling it in twice from a plain leaf buys nothing.
 *
 * NOT where every `process.env` read gathers — this file holds the flags the
 * two "must agree" modules share, and nothing more. Direct reads also live in
 * lib/env.ts, poller.ts:133, tunnel.ts:94, catalog/lockfile.ts:40,
 * catalog/save.ts:26, e2e-only.ts:26 and db.ts:77, each next to the one
 * module that cares. Nothing is lost by that: check:docs audits the README
 * Configuration table against every `process.env.<NAME>` under lib/, app/,
 * scripts/ and proxy.ts (scripts/check-docs.mjs), so a variable read
 * anywhere in the app is still audited.
 */

import { resolve } from "node:path";

/**
 * The directory every piece of Studio's local state lives in — the
 * per-environment SQLite files and the shared state.json.
 *
 * STUDIO_DATA_DIR overrides it: the e2e suite points it at a throwaway
 * directory so tests never touch the developer's data. RESOLVED, not joined,
 * so an absolute override is honoured as given — `join(cwd, "/tmp/x")` yields
 * `<cwd>/tmp/x`, which silently wrote into the repo and forced every unit
 * test to pass its temp directory through `relative()` first.
 *
 * `turbopackIgnore` because the path is only ever read at RUNTIME, by the
 * SQLite client and the state file. Without it Turbopack sees a
 * `process.cwd()` it cannot fold to a constant, assumes the build output has
 * to carry whatever might be under it, and traces the entire project into
 * the server bundle — the warning `next build` prints, and its own suggested
 * opt-out.
 */
export function dataDir(): string {
  return resolve(
    /*turbopackIgnore: true*/ process.cwd(),
    process.env.STUDIO_DATA_DIR || ".studio",
  );
}

/**
 * Checks if the required PayPal credentials are present in env.
 * Only call this in Server Components or Server Actions.
 */
export function hasCredentials(): boolean {
  return !!(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET);
}

/**
 * Offline is forced by the environment when there are no credentials, or when
 * PAYPAL_ENVIRONMENT=offline is set explicitly. This check is synchronous and
 * does not consult the database.
 */
export function forcedOfflineByEnv(): boolean {
  return process.env.PAYPAL_ENVIRONMENT === "offline" || !hasCredentials();
}

/** True when PAYPAL_ENVIRONMENT explicitly pins offline (not the no-creds case). */
export function pinnedOfflineByEnv(): boolean {
  return process.env.PAYPAL_ENVIRONMENT === "offline";
}

/** True when PAYPAL_ENVIRONMENT selects the live account. */
export function isLiveEnv(): boolean {
  return process.env.PAYPAL_ENVIRONMENT === "live";
}

/**
 * The literal PAYPAL_ENVIRONMENT value the process was started with, or null
 * when unset.
 */
export function rawEnvironment(): string | null {
  return process.env.PAYPAL_ENVIRONMENT || null;
}

/** The raw client id, or undefined when unset. */
export function paypalClientId(): string | undefined {
  return process.env.PAYPAL_CLIENT_ID;
}

/** The raw client secret, or undefined when unset. Never logged or exposed. */
export function paypalClientSecret(): string | undefined {
  return process.env.PAYPAL_CLIENT_SECRET;
}
