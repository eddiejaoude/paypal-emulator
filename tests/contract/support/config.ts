/**
 * The contract suite's configuration gate — credentials in, or a safe skip;
 * a sandbox host, or a refusal before a single byte leaves the machine.
 *
 * Four rules, in this order, and every one of them is a unit test
 * (tests/unit/contract-config.test.ts):
 *
 *  1. **Process environment wins.** `.env.contract.local` is a convenience for
 *     a developer's machine; the GitHub Action injects repo secrets as real
 *     environment variables. A value already in `process.env` is therefore
 *     never overwritten by the file, so the Action needs no file at all and a
 *     one-off `PAYPAL_CONTRACT_CLIENT_ID=… npm run test:contract` beats a
 *     stale file.
 *  2. **No credentials is a SKIP, not a failure.** Absent and empty-string are
 *     the same thing: `PAYPAL_CONTRACT_CLIENT_SECRET=` in a half-filled file
 *     means "not configured". The suite then reports skipped tests, prints
 *     SETUP_INSTRUCTIONS and exits 0, so `npm run test:contract` is safe to
 *     run (and to document) on a machine that has no sandbox app.
 *  3. **A non-sandbox host is a hard error, thrown here.** The API base is
 *     hard-coded; `PAYPAL_CONTRACT_API_BASE` exists only so a proxy or a
 *     recorded stand-in can be pointed at (the same seam lib/env.ts offers
 *     PayPal Emulator itself), and it is validated BEFORE any client is constructed.
 *     Any host that is not PayPal's sandbox throws. PayPal Emulator has no live mode
 *     to be pointed at any more (#274), but this suite carries real
 *     credentials to a real account, so "it cannot reach production" is
 *     checked here rather than inherited from somebody else's refusal.
 *  4. **`PAYPAL_CONTRACT_REQUIRED=1` turns rule 2 inside out.** A skipped run
 *     and a passing one are the same green tick, which is fine for a
 *     developer's machine and useless for anyone who asked for the sandbox to
 *     be exercised (#283). Set the flag and an absent credential is a THROWN
 *     refusal naming the variable that is missing, rather than a skip. Unset,
 *     empty and `0` leave rule 2 exactly as it was, because that is the
 *     default every contributor runs under; anything else is refused rather
 *     than ignored, so `PAYPAL_CONTRACT_REQUIRED=true` cannot arm nothing and
 *     look armed.
 *
 * Nothing here logs a credential. The values are read, length-checked and
 * handed to the client; every message this module can print names variables
 * and hosts only.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The one API base the suite talks to. Not configurable, by design. */
export const SANDBOX_API_BASE = "https://api-m.sandbox.paypal.com";

/**
 * The hosts an override may name. `api-m.` is the current REST host and
 * `api.` its older alias; PayPal still answers both for sandbox, and a
 * developer pasting either from the docs should not be told they are trying
 * to reach production.
 */
export const ALLOWED_API_HOSTS: readonly string[] = [
  "api-m.sandbox.paypal.com",
  "api.sandbox.paypal.com",
];

export const CONTRACT_ENV_FILE = ".env.contract.local";
export const CLIENT_ID_VAR = "PAYPAL_CONTRACT_CLIENT_ID";
export const CLIENT_SECRET_VAR = "PAYPAL_CONTRACT_CLIENT_SECRET";
export const API_BASE_VAR = "PAYPAL_CONTRACT_API_BASE";
export const REQUIRED_VAR = "PAYPAL_CONTRACT_REQUIRED";

/**
 * The one value that arms rule 4, and the only other one it accepts.
 *
 * Exactly "1" is the convention every PayPal Emulator flag already uses
 * (lib/env-flags.ts, `pinnedOfflineByEnv`), and for the same reason: a flag
 * that reads `=false` as "yes" is a trap. `0` is spelled out beside it
 * because this one is a GATE — the value a CI job templates in when it wants
 * the old behaviour — and "unset it" is not an option a workflow `env:` block
 * has.
 */
export const REQUIRED_ON = "1";
export const REQUIRED_OFF = "0";

/**
 * The prefix every resource this suite creates carries, so anything it leaves
 * behind in the sandbox account is identifiable at a glance — products cannot
 * be deleted through the API, so the name is the only cleanup a human has.
 * Kept short on purpose: a `<prefix>-<runid>-<label>` request id must stay
 * under the 40-character opaque-run rule in lib/scrub.ts, or failure output
 * redacts the one id a reader needs to find the call.
 */
export const RESOURCE_PREFIX = "emulator-contract";

/**
 * What a developer with no sandbox app needs to know, printed by the skip.
 * Long on purpose: the alternative is a skipped suite nobody knows how to
 * turn on.
 */
export const SETUP_INSTRUCTIONS = `
The PayPal sandbox contract suite was SKIPPED — no sandbox credentials.

To run it:

  1. Sign in at https://developer.paypal.com/dashboard and switch to Sandbox.
  2. Create a NEW sandbox business account and a NEW REST app on it, used for
     nothing else. This suite creates products, plans, subscriptions and
     webhook endpoints; a throwaway app keeps that residue away from the
     account you demo PayPal Emulator with.
  3. Write the app's credentials to ${CONTRACT_ENV_FILE} in the repo root
     (gitignored — never commit it):

       ${CLIENT_ID_VAR}=<the sandbox app's client id>
       ${CLIENT_SECRET_VAR}=<the sandbox app's secret>

  4. npm run test:contract

Environment variables already set in the process take precedence over the
file, which is how the manual "PayPal sandbox contract" GitHub Action runs it
from repository secrets.

A run that must NOT quietly skip sets ${REQUIRED_VAR}=${REQUIRED_ON}: the
suite then fails with the missing variable named, instead of printing this.

The suite only ever calls ${SANDBOX_API_BASE}. Live credentials are refused:
the API base is hard-coded, and an override naming a non-sandbox host fails
before the first request. See CONTRIBUTING.md → "PayPal sandbox contract
suite".
`.trim();

/**
 * A configuration the suite refuses to run under. Never carries a value.
 *
 * `options` carries the cause of a refusal that had one: the preflight in
 * global-setup.ts refuses because `fetch` threw, and the DNS or TLS error
 * underneath it is the half that says WHY the sandbox could not be reached.
 */
export class ContractConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ContractConfigError";
  }
}

export interface ReadyContractConfig {
  ready: true;
  /** Always a sandbox origin, no trailing slash. */
  apiBase: string;
  clientId: string;
  clientSecret: string;
  /**
   * True when `PAYPAL_CONTRACT_REQUIRED=1` armed rule 4.
   *
   * It sits on the READY half only, and that is the point: a required run
   * that has no credentials never becomes a configuration, it throws. So
   * "skipped and required" cannot be spelled, and the one thing a reader of
   * this flag can still ask — must this run PROVE it reached the sandbox? —
   * is the only question it answers (global-setup.ts's preflight).
   */
  required: boolean;
}

export interface SkippedContractConfig {
  ready: false;
  /** Which variable is missing, for the skip line. Never a value. */
  reason: string;
}

export type ContractConfig = ReadyContractConfig | SkippedContractConfig;

/** The subset of an environment this module reads. */
export type ContractEnv = Record<string, string | undefined>;

/**
 * `KEY=value` lines from a dotenv-style file. Deliberately minimal — no
 * variable expansion, no multi-line values, no dependency: the file holds two
 * opaque credentials, and a parser that interpolates is a parser that can
 * mangle a secret containing `$`.
 *
 * Understood: blank lines, `#` comments, `export ` prefixes, and one pair of
 * surrounding single or double quotes.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const withoutExport = line.startsWith("export ") ? line.slice(7) : line;
    const eq = withoutExport.indexOf("=");
    if (eq <= 0) continue;
    const name = withoutExport.slice(0, eq).trim();
    let value = withoutExport.slice(eq + 1).trim();
    const quoted =
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")));
    if (quoted) value = value.slice(1, -1);
    out[name] = value;
  }
  return out;
}

// Absent and present-but-empty are the same thing everywhere below:
// `(value ?? "").trim() === ""`.

/**
 * The file's values UNDER the process environment: a variable the process
 * already carries (a repo secret in CI, an inline override locally) wins, and
 * a blank process value is treated as absent so an exported-but-empty shell
 * variable cannot mask the file.
 */
export function mergeContractEnv(
  processEnv: ContractEnv,
  fileEnv: Record<string, string>,
): ContractEnv {
  const merged: ContractEnv = { ...processEnv };
  for (const [name, value] of Object.entries(fileEnv)) {
    if ((merged[name] ?? "").trim() === "") merged[name] = value;
  }
  return merged;
}

/**
 * The validated API base, or a throw. Runs before any client exists, so a
 * misconfigured run cannot make a request at all.
 */
function resolveApiBase(env: ContractEnv): string {
  const override = (env[API_BASE_VAR] ?? "").trim();
  if (override === "") return SANDBOX_API_BASE;

  const raw = override.replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ContractConfigError(
      `${API_BASE_VAR} is not a URL. The contract suite talks to ` +
        `${SANDBOX_API_BASE} only; unset ${API_BASE_VAR} to use it.`,
    );
  }
  if (!ALLOWED_API_HOSTS.includes(url.host)) {
    throw new ContractConfigError(
      `Refusing to run: ${API_BASE_VAR} points at "${url.host}", which is ` +
        `not a PayPal sandbox host. This suite creates and deletes real ` +
        `resources, so it may only talk to ` +
        `${ALLOWED_API_HOSTS.join(" or ")}. No request was made. Unset ` +
        `${API_BASE_VAR} to use ${SANDBOX_API_BASE}.`,
    );
  }
  if (url.protocol !== "https:") {
    throw new ContractConfigError(
      `Refusing to run: ${API_BASE_VAR} uses ${url.protocol}//, and ` +
        `credentials may only be sent over https. No request was made.`,
    );
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/$/, "")}`;
}

/**
 * Whether this run must exercise the sandbox rather than skip.
 *
 * Only "1" arms it and only "0" (and absent, and empty) disarms it: anything
 * else is a declaration nobody can read back. A workflow that templates in
 * `${{ inputs.required }}` and gets `true` would otherwise run the suite in
 * the mode it was explicitly told not to, and report green.
 */
function contractRequired(env: ContractEnv): boolean {
  const value = (env[REQUIRED_VAR] ?? "").trim();
  if (value === "" || value === REQUIRED_OFF) return false;
  if (value === REQUIRED_ON) return true;
  throw new ContractConfigError(
    `Refusing to run: ${REQUIRED_VAR} is set to "${value}", which is ` +
      `neither ${REQUIRED_ON} (this run must reach PayPal's sandbox) nor ` +
      `${REQUIRED_OFF} (it may skip). Set one of those two, or unset ` +
      `${REQUIRED_VAR}.`,
  );
}

/**
 * The configuration for this run.
 *
 * Throws `ContractConfigError` for a configuration that must never reach the
 * network, and for one that has been DECLARED necessary and is not there
 * (rule 4); returns `{ ready: false }` for one that is merely absent.
 *
 * On the live-credential question: a sandbox client id and a live one are
 * indistinguishable by inspection — both are 80-character opaque strings, and
 * PayPal publishes no prefix or checksum that separates them. So the guard is
 * the HOST: live credentials sent to `api-m.sandbox.paypal.com` earn a 401 and
 * move no money. The PAYPAL_ENVIRONMENT check below is the second half, and
 * it is deliberately not inherited: PayPal Emulator itself refuses to boot when that
 * variable declares live intent (lib/env-flags.ts), but this suite is a plain
 * vitest process that never loads PayPal Emulator's env leaf, so a shell carrying the
 * declaration has to be refused again here.
 */
export function resolveContractConfig(env: ContractEnv): ContractConfig {
  if ((env.PAYPAL_ENVIRONMENT ?? "").trim().toLowerCase() === "live") {
    throw new ContractConfigError(
      "Refusing to run: PAYPAL_ENVIRONMENT=live is set in this environment. " +
        "The contract suite is sandbox-only — run it in a shell that has not " +
        "declared live intent. No request was made.",
    );
  }

  // Validated first, and unconditionally: a refused base with no credentials
  // must still fail loudly rather than skip quietly, because the next thing
  // the developer does is add the credentials.
  const apiBase = resolveApiBase(env);

  // Read before the credentials, so a malformed declaration is refused on a
  // machine that has them too: the value decides what an absent credential
  // means, and a run cannot be told its own mode is unreadable only on the
  // days it would have skipped.
  const required = contractRequired(env);

  const clientId = (env[CLIENT_ID_VAR] ?? "").trim();
  const clientSecret = (env[CLIENT_SECRET_VAR] ?? "").trim();
  const missing = [
    ...(clientId === "" ? [CLIENT_ID_VAR] : []),
    ...(clientSecret === "" ? [CLIENT_SECRET_VAR] : []),
  ];
  if (missing.length > 0) {
    if (!required) {
      return { ready: false, reason: `${missing.join(" and ")} not set` };
    }
    // The prerequisite is named one per variable, because "credentials are
    // missing" sends a reader to check both when one of them is already
    // there.
    throw new ContractConfigError(
      `Refusing to skip: ${REQUIRED_VAR}=${REQUIRED_ON} says this run must ` +
        `exercise PayPal's sandbox, and ${missing.join(" and ")} ` +
        `${missing.length === 1 ? "is" : "are"} not set. Supply ` +
        `${missing.length === 1 ? "it" : "them"} in ${CONTRACT_ENV_FILE} in ` +
        `the repo root, or as environment variables (which is how the ` +
        `GitHub Action passes repository secrets), or set ` +
        `${REQUIRED_VAR}=${REQUIRED_OFF} to let the suite skip. No request ` +
        `was made.`,
    );
  }

  return {
    ready: true,
    apiBase,
    clientId,
    clientSecret,
    required,
  };
}

/** `.env.contract.local`'s contents, or null when there is no such file. */
export function readContractEnvFile(root: string): string | null {
  try {
    return readFileSync(join(root, CONTRACT_ENV_FILE), "utf8");
  } catch {
    return null;
  }
}

/**
 * Read the file, merge it under the process environment, and resolve. The one
 * entry point the suite's setup and its GitHub Action path both use.
 */
export function loadContractConfig(
  root: string,
  processEnv: ContractEnv,
): ContractConfig {
  const text = readContractEnvFile(root);
  const env = mergeContractEnv(
    processEnv,
    text === null ? {} : parseEnvFile(text),
  );
  return resolveContractConfig(env);
}
