/**
 * The two sentences that say what PayPal Emulator is not, and how settled it
 * is (#1361). ONE definition each, because the landing page, the setup wizard
 * and the dashboard shell all print them. README.md and app/docs/page.mdx
 * carry the same words as prose, since neither can import them.
 *
 * Client-safe on purpose, like lib/mode-copy.ts: no `server-only` fence and
 * nothing from `process.env`, so the setup wizard (a Client Component) and
 * the server-rendered pages share them.
 */

/** Printed at the end of every dashboard route. */
export const NOT_A_PAYPAL_PROJECT = "This is not a PayPal project.";

/** Appended to the landing footer and the setup wizard's trademark line. */
export const BETA_NOTICE =
  "PayPal Emulator is in beta. Features may change between releases.";
