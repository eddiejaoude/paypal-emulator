/**
 * Environment flags — the zero-import leaf lib/env.ts and lib/state-store.ts
 * both read, so the offline / data-dir logic the two "must agree" on lives in
 * exactly ONE place instead of being copied between them.
 *
 * It used to answer "does PayPal Emulator have credentials?" too. It cannot any more:
 * credentials are stored profiles in the state file, so the question is a
 * state read, and this leaf may not import lib/state-store — state-store
 * imports THIS module for `dataDir()`, so the dependency only runs one way.
 * `hasStoredCredentials()` / `storedProfileCount()` therefore live in
 * lib/state-store.ts, next to the synchronous mtime-cached read they need,
 * and this file no longer looks at PAYPAL_CLIENT_ID or PAYPAL_CLIENT_SECRET
 * at all.
 *
 * PAYPAL_ENVIRONMENT is likewise no longer an input: offline is pinned by
 * PAYPAL_EMULATOR_OFFLINE=1 and the target is always the sandbox. The variable is only
 * still READ in the refusal below — a process started with
 * `PAYPAL_ENVIRONMENT=live` must still be refused, because reading a declared
 * live intent as "sandbox" is how a developer ends up trusting a gate that no
 * longer exists, and any other value is warned about once so "offline" in a
 * pre-Phase-2 `.env.local` cannot be ignored in silence.
 *
 * Deliberately importless (only node built-ins): lib/db.ts imports
 * state-store to decide which file to open and lib/env.ts imports state-store
 * too, so a shared leaf both sit under must never reach back into either —
 * that would be a cycle. No `import "server-only"` for the same reason:
 * state-store already carries the fence, and pulling it in twice from a plain
 * leaf buys nothing.
 *
 * NOT where every `process.env` read gathers — this file holds the flags the
 * two "must agree" modules share, plus the live-intent refusal (which the
 * root instrumentation.ts needs before any server-only module may be
 * imported). Direct reads also live in lib/env.ts, poller.ts, tunnel.ts,
 * catalog/lockfile.ts, catalog/save.ts, e2e-only.ts, startup-wiring.ts and
 * db.ts, each next to the one module that cares. Nothing is lost by that:
 * check:docs audits the Configuration table (/docs/configuration) against every
 * `process.env.<NAME>` under lib/, app/, scripts/ and proxy.ts
 * (scripts/check-docs.mjs), so a variable read anywhere in the app is still
 * audited.
 *
 * What that scattering DOES require is that every one of those reads happens
 * at CALL time. A read captured into a module-level constant — or a constant
 * derived from a call to one of these accessors, which is what
 * `PRESERVED_PREFIX` in lib/state-store.ts was — is answered as the module
 * loads, and ESM hoists imports above every statement, so nothing downstream
 * can correct it. That is #285, and it is the one rule this design cannot be
 * safe without, so it is a check rather than a convention: `env-lazy` in
 * scripts/check-docs.mjs refuses a module-load capture anywhere under lib/,
 * app/ or components/, with the exceptions and their reasons in its
 * ALLOWLIST.envAtLoad (#286).
 */

import { isAbsolute, relative, resolve } from "node:path";

/**
 * The directory every piece of PayPal Emulator's local state lives in — the
 * per-environment SQLite files and the shared state.json.
 *
 * PAYPAL_EMULATOR_DATA_DIR overrides it: the e2e suite points it at a throwaway
 * directory so tests never touch the developer's data. The override goes
 * through `resolvePathOverride` below, which is the same rule the two catalog
 * variables get — resolved rather than joined, so an absolute value is
 * honoured as given, and refused when it is set but blank (#368).
 *
 * `resolve`, not `join`, was already the rule here: `join(cwd, "/tmp/x")`
 * yields `<cwd>/tmp/x`, which silently wrote into the repo and forced every
 * unit test to pass its temp directory through `relative()` first. What #368
 * changed is the blank half: `PAYPAL_EMULATOR_DATA_DIR="   "` resolved to `<cwd>/   `
 * and `mkdirSync` created it (lib/state-store.ts, lib/db.ts), so every
 * database, the state file and the offline signing key went into a directory
 * named after whitespace and nothing said so.
 *
 * The `turbopackIgnore` that used to sit on this function's own
 * `process.cwd()` now lives on the helper's, for the same reason: the path is
 * only ever read at RUNTIME, and a `process.cwd()` Turbopack cannot fold to a
 * constant makes it trace the entire project into the server bundle.
 */
export function dataDir(): string {
  return resolvePathOverride(
    "PAYPAL_EMULATOR_DATA_DIR",
    process.env.PAYPAL_EMULATOR_DATA_DIR,
    ".paypal-emulator",
  );
}

/**
 * Resolve a path an environment variable may override: the one rule all three
 * of PayPal Emulator's path variables get, PAYPAL_EMULATOR_DATA_DIR, PAYPAL_EMULATOR_CATALOG_FILE and
 * PAYPAL_EMULATOR_CATALOG_LOCKFILE.
 *
 * Two behaviours, both of them lessons:
 *
 *   • RESOLVED, not joined, so an absolute override is honoured as given.
 *     `join(cwd, "/tmp/x")` is `<cwd>/tmp/x`, so pointing a variable at
 *     /tmp/probe.json created a `tmp/` directory inside the working tree and
 *     said nothing: the path in the log line reads plausibly either way, so
 *     the developer believes they redirected the write and has instead made
 *     one more file to clean up (#255).
 *
 *   • A variable that IS set but holds nothing but whitespace is REFUSED,
 *     rather than turned into a filename. `PAYPAL_EMULATOR_CATALOG_LOCKFILE="   "`
 *     wrote a file literally named three spaces into the repo root, and the
 *     empty-string case was worse: it resolved to the directory itself, whose
 *     EISDIR the lockfile read swallowed, so the failure surfaced only after
 *     a product and a plan had already been created at PayPal (#255).
 *     `PAYPAL_EMULATOR_CATALOG_FILE=` with nothing after the `=` is the input that
 *     produced the second of those, and `="   "` the first, so both are
 *     things a developer types rather than hypotheticals.
 *
 * The variable is read by its caller, not here: `check:docs` audits the
 * Configuration table (/docs/configuration) against literal `process.env.<NAME>` reads
 * (scripts/check-docs.mjs), and a dynamic `process.env[variable]` lookup
 * would take both catalog variables out of that audit.
 *
 * `""` IS a blank value here, and that is the decision #368 asked for.
 * `dataDir()` used to read `process.env.PAYPAL_EMULATOR_DATA_DIR || ".paypal-emulator"`, so an
 * empty value meant the default and only whitespace misbehaved. One rule for
 * the three variables is worth more than that convenience: a variable a
 * developer took the trouble to write is a variable they meant, "unset" is
 * how the default is asked for, and two readings differing by variable is how
 * #255 came to be reported twice. The refusal is cheap to recover from, by
 * deleting the line, and it happens before anything is created.
 *
 * `turbopackIgnore` for the same reason as `dataDir()`.
 */
export function resolvePathOverride(
  variable: string,
  value: string | undefined,
  fallback: string,
): string {
  if (value !== undefined && value.trim() === "") {
    throw new Error(
      `${variable} is set to a blank value, which is not a path. Unset it to ` +
        `use the default (${fallback}), or give it a path: a relative path ` +
        `resolves against the working directory, and an absolute path is ` +
        `used as given.`,
    );
  }
  return resolve(/*turbopackIgnore: true*/ process.cwd(), value ?? fallback);
}

/**
 * `name` resolved inside `dir`, or a refusal unless it is a bare file name
 * directly in it (#1483).
 *
 * Every name that reaches this was shape-checked by its caller first: a
 * profile id against PROFILE_ID_SHAPE in `envDbFile` (lib/db.ts), a workflow
 * id against `isWorkflowId` in lib/workflow-store.ts. This is the second
 * line, at the path the file call receives, so a future caller that skips
 * the shape check still cannot reach outside the directory, and so code
 * scanning sees the containment where it flags the path (js/path-injection).
 *
 * Resolved, then made relative to the directory, and the result has to be
 * the name it was given. A parent step, an absolute path, another drive and
 * the directory itself all come back as something else, and so does any
 * name that normalizes to a different one (`./x`, `a/../b`, a trailing
 * separator, `sandbox./../offline.db`). A name that still holds a separator
 * after that is a subpath (`sub/x.json`), refused too. Both separators are
 * checked, `/` and `\`, so a Windows form stays refused on POSIX, where `\`
 * would otherwise be a literal character in the name.
 *
 * The parent check is `rel.startsWith("..")`, not `..` followed by a
 * separator, on purpose: it also refuses a harmless name such as `..x` or
 * `...`, and it is the form js/path-injection recognizes as containment. No
 * name the callers build starts with a dot.
 *
 * It lives here, beside `dataDir()`, because every directory it guards is
 * under `dataDir()`, and a store that builds file paths from names should
 * not have to import the libSQL client module to check one.
 */
export function pathInsideDir(dir: string, name: string): string {
  const path = resolve(dir, name);
  const rel = relative(dir, path);
  if (
    rel === "" ||
    rel.startsWith("..") ||
    isAbsolute(rel) ||
    rel !== name ||
    /[/\\]/.test(rel)
  ) {
    throw new Error(
      `PayPal Emulator refused the file name ${JSON.stringify(name)}: it does not name a file directly inside ${dir}, so no file was touched. Pass a bare file name with no ".." and no directory separators.`,
    );
  }
  return path;
}

/**
 * Offline is pinned by the environment. Replaces `PAYPAL_ENVIRONMENT=offline`:
 * that variable also used to select live, and a single value of it deciding
 * both "which account" and "run detached from PayPal" is what made the old
 * mode resolution hard to reason about. PAYPAL_EMULATOR_OFFLINE=1 says only the one
 * thing.
 *
 * Exactly "1" — not "true", not any non-empty value. A flag that accepts
 * `PAYPAL_EMULATOR_OFFLINE=false` as "yes, offline" is a trap, and the e2e suite and
 * the README both quote the single documented form.
 *
 * Synchronous and consults nothing: lib/state-store.ts calls it while
 * deciding which database file to open, before any await is possible.
 */
export function pinnedOfflineByEnv(): boolean {
  return process.env.PAYPAL_EMULATOR_OFFLINE === "1";
}

/**
 * Exact user-facing tail of the boot refusal. Docs and tests quote it
 * verbatim, so it is a constant rather than an inline string.
 */
export const LIVE_REFUSAL_MESSAGE =
  "PayPal Emulator never targets PayPal live: it runs against the PayPal sandbox or " +
  "fully offline. Remove the variable and restart.";

/**
 * The environment variable that declares live intent, formatted for the
 * refusal, or null when nothing does.
 *
 * PAYPAL_ENVIRONMENT wins when both are present: it is the variable that
 * would have chosen the account, so it is the one worth naming.
 *
 * PAYPAL_EMULATOR_ALLOW_LIVE counts however it is set — including `false`, including
 * empty. It only ever existed to unlock live writes, so a process still
 * carrying it was configured against an environment PayPal Emulator no longer has;
 * quietly resolving that process to sandbox is exactly how a developer ends
 * up believing a live gate is still watching one that is gone.
 *
 * PAYPAL_ENVIRONMENT is TRIMMED and LOWERCASED first, and the refusal names
 * the canonical `live` whatever was typed. An exact `=== "live"` let
 * `PAYPAL_ENVIRONMENT=LIVE` (or `Live`, or a quoted `" live "` — dotenv keeps
 * whitespace inside quotes) sail past this check: the server started,
 * envForDataSource resolved the process to the sandbox environment, and
 * Settings called it "not a recognised value". That is the silent downgrade
 * to sandbox this whole refusal exists to prevent, and the contract suite
 * already normalises the same way (tests/contract/support/config.ts), so an
 * unnormalised compare here made PayPal Emulator's two refusals disagree about the
 * same variable.
 */
export function liveIntentDeclared(): string | null {
  if ((process.env.PAYPAL_ENVIRONMENT ?? "").trim().toLowerCase() === "live") {
    return "PAYPAL_ENVIRONMENT=live";
  }
  if (process.env.PAYPAL_EMULATOR_ALLOW_LIVE !== undefined)
    return "PAYPAL_EMULATOR_ALLOW_LIVE";
  return null;
}

// Warned once per process, not per call: assertNoLiveIntent runs at boot, but
// nothing stops a second caller, and a line repeated on every request reads
// as a fault rather than as a note about configuration.
let warnedIgnoredEnvironment = false;

/**
 * Refuse the boot when the environment declares live intent. Wired into the
 * root instrumentation.ts `register()`, which Next runs at startup in
 * `next dev` and on the first request in `next start` — either way before any
 * app code serves that request (see instrumentation.ts for the trace). The
 * refusal has to fail the process, because a warning on a variable nobody
 * reads any more is indistinguishable from being ignored.
 *
 * A NON-live PAYPAL_ENVIRONMENT only warns, and this is the one place that
 * can: it is the last reader of the variable, and boot is the only moment the
 * operator is looking. `PAYPAL_ENVIRONMENT=offline` used to resolve offline
 * even with a credential pair present; that pair is inert now — PayPal Emulator takes
 * credentials from stored profiles only — the pin is `PAYPAL_EMULATOR_OFFLINE=1`
 * alone, and so a stored sandbox makes the first dashboard load run a real
 * token exchange, the opposite of what the operator wrote down. Silently
 * ignoring a variable that used to choose the target is not a thing a tool
 * gets to do quietly.
 */
export function assertNoLiveIntent(): void {
  const declared = liveIntentDeclared();
  if (!declared) {
    const environment = (process.env.PAYPAL_ENVIRONMENT ?? "").trim();
    if (environment && !warnedIgnoredEnvironment) {
      warnedIgnoredEnvironment = true;
      console.warn(
        `[paypal-emulator] PAYPAL_ENVIRONMENT=${environment} is no longer read: ` +
          "PayPal Emulator runs against the PayPal sandbox or fully offline. Pin " +
          "offline with PAYPAL_EMULATOR_OFFLINE=1 instead.",
      );
    }
    return;
  }
  throw new Error(
    `Refusing to start: ${declared} is set. ${LIVE_REFUSAL_MESSAGE}`,
  );
}
