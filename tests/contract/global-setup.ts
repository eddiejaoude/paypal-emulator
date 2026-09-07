/**
 * The run's gate, once per `npm run test:contract`.
 *
 * Vitest runs a globalSetup in the main process BEFORE any test file is
 * loaded, which is exactly where the two decisions belong:
 *
 *   • a non-sandbox API base — or a shell that has declared live intent —
 *     THROWS here, so the run dies before a client exists and before a
 *     single request is made;
 *   • no credentials prints the setup instructions ONCE, rather than once per
 *     test file, and the suite then reports skipped tests and exits 0.
 *
 * Nothing else happens here: the test file loads the same configuration for
 * itself (worker processes do not share this one's memory) through the same
 * pure function, so there is one rule and two readers of it.
 */

import { loadContractConfig, SETUP_INSTRUCTIONS } from "./support/config";

export default function setup(): void {
  const config = loadContractConfig(process.cwd(), process.env);
  if (!config.ready) {
    // Not a warning and not a failure: the suite is opt-in, and this is the
    // one place a developer finds out how to opt in.
    console.log(`\n${SETUP_INSTRUCTIONS}\n`);
    return;
  }
  console.log(
    `\nPayPal sandbox contract suite → ${config.apiBase}\n` +
      "  Creates products, plans, subscriptions and webhook endpoints named " +
      "studio-contract-*.\n" +
      "  Webhooks are deleted and plans deactivated afterwards; products " +
      "cannot be deleted through the API.\n",
  );
}
