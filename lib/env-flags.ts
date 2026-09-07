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
 * two "must agree" modules share, plus the live-intent refusal (which the
 * root instrumentation.ts needs before any server-only module may be
 * imported). Direct reads also live in lib/env.ts, poller.ts, tunnel.ts,
 * catalog/lockfile.ts, catalog/save.ts, e2e-only.ts and db.ts, each next to
 * the one module that cares. Nothing is lost by that: check:docs audits the
 * README Configuration table against every `process.env.<NAME>` under lib/,
 * app/, scripts/ and proxy.ts (scripts/check-docs.mjs), so a variable read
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

/**
 * Exact user-facing tail of the boot refusal. Docs and tests quote it
 * verbatim, so it is a constant rather than an inline string.
 */
export const LIVE_REFUSAL_MESSAGE =
  "Studio never targets PayPal live: it runs against the PayPal sandbox or " +
  "fully offline. Remove the variable and restart.";

/**
 * The environment variable that declares live intent, formatted for the
 * refusal, or null when nothing does.
 *
 * PAYPAL_ENVIRONMENT wins when both are present: it is the variable that
 * would have chosen the account, so it is the one worth naming.
 *
 * STUDIO_ALLOW_LIVE counts however it is set — including `false`, including
 * empty. It only ever existed to unlock live writes, so a process still
 * carrying it was configured against an environment Studio no longer has;
 * quietly resolving that process to sandbox is exactly how a developer ends
 * up believing a live gate is still watching one that is gone.
 *
 * PAYPAL_ENVIRONMENT is TRIMMED and LOWERCASED first, and the refusal names
 * the canonical `live` whatever was typed. An exact `=== "live"` let
 * `PAYPAL_ENVIRONMENT=LIVE` (or `Live`, or a quoted `" live "` — dotenv keeps
 * whitespace inside quotes) sail past this check: the server started,
 * envForDataSource mapped it to sandbox.db, and Settings called it "not a
 * recognised value". That is the silent downgrade to sandbox this whole
 * refusal exists to prevent, and the contract suite already normalises the
 * same way (tests/contract/support/config.ts), so an unnormalised compare
 * here made Studio's two refusals disagree about the same variable.
 */
export function liveIntentDeclared(): string | null {
  if ((process.env.PAYPAL_ENVIRONMENT ?? "").trim().toLowerCase() === "live") {
    return "PAYPAL_ENVIRONMENT=live";
  }
  if (process.env.STUDIO_ALLOW_LIVE !== undefined) return "STUDIO_ALLOW_LIVE";
  return null;
}

/**
 * Refuse the boot when the environment declares live intent. Wired into the
 * root instrumentation.ts `register()`, which Next runs at startup in
 * `next dev` and on the first request in `next start` — either way before any
 * app code serves that request (see instrumentation.ts for the trace). The
 * refusal has to fail the process, because a warning on a variable nobody
 * reads any more is indistinguishable from being ignored.
 */
export function assertNoLiveIntent(): void {
  const declared = liveIntentDeclared();
  if (!declared) return;
  throw new Error(
    `Refusing to start: ${declared} is set. ${LIVE_REFUSAL_MESSAGE}`,
  );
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
