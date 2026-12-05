/**
 * Every `PAYPAL_EMULATOR_*` environment variable PayPal Emulator's code reads,
 * and the startup check that names any other one (#1221).
 *
 * A mistyped variable (`PAYPAL_EMULATOR_FORWAD_URL`) used to be ignored
 * without a word, so the setting it was meant to change silently kept its
 * default. instrumentation.ts warns once per unknown name at boot instead.
 *
 * The list is not maintained by memory: `scripts/check-docs.mjs` (check
 * `env-known`) collects every `process.env.PAYPAL_EMULATOR_*` read under the
 * same surface its Configuration-table check audits and fails when a name read there is
 * missing here, or a name here is read nowhere. It reads this file's string
 * literals as text, so keep each name a plain double-quoted string.
 *
 * `.mjs` with JSDoc rather than `.ts`, like lib/heading-slug.mjs, because the
 * docs gate runs under plain `node` and imports nothing from a build step.
 */

/** @type {readonly string[]} */
export const PAYPAL_EMULATOR_ENV_NAMES = Object.freeze([
  "PAYPAL_EMULATOR_ALLOW_LIVE",
  "PAYPAL_EMULATOR_CATALOG_FILE",
  "PAYPAL_EMULATOR_CATALOG_LOCKFILE",
  "PAYPAL_EMULATOR_DATA_DIR",
  "PAYPAL_EMULATOR_DOCS_SITE_URL",
  "PAYPAL_EMULATOR_E2E",
  "PAYPAL_EMULATOR_E2E_VISUAL_PLATFORM",
  "PAYPAL_EMULATOR_FORWARD_UNVERIFIED",
  "PAYPAL_EMULATOR_FORWARD_URL",
  "PAYPAL_EMULATOR_FROZEN_NOW",
  "PAYPAL_EMULATOR_LOGIN_CLIENTS",
  "PAYPAL_EMULATOR_MCP",
  "PAYPAL_EMULATOR_MOCK_URL",
  "PAYPAL_EMULATOR_OFFLINE",
  "PAYPAL_EMULATOR_PAYPAL_API_BASE",
  "PAYPAL_EMULATOR_POLL_INTERVAL_MS",
  "PAYPAL_EMULATOR_RESUME_SYNC_DUE_MS",
  "PAYPAL_EMULATOR_TRUSTED_HOSTS",
  "PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID",
  "PAYPAL_EMULATOR_URL",
]);

const PREFIX = "PAYPAL_EMULATOR_";

/**
 * The names in `env` that start with `PAYPAL_EMULATOR_` and that PayPal
 * Emulator does not read, sorted. A name set to the empty string counts as
 * set: it is still a line somebody wrote. The match is case-sensitive, like
 * `process.env` on Linux, so `paypal_emulator_offline` is not one of ours and
 * is not reported.
 *
 * @param {Readonly<Record<string, string | undefined>>} env
 * @returns {string[]}
 */
export function unknownPayPalEmulatorVars(env) {
  return Object.keys(env)
    .filter(
      (name) =>
        name.startsWith(PREFIX) &&
        env[name] !== undefined &&
        !PAYPAL_EMULATOR_ENV_NAMES.includes(name),
    )
    .sort();
}
