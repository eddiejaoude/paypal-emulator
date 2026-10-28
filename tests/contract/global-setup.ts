/**
 * The run's gate, once per `npm run test:contract`.
 *
 * Vitest runs a globalSetup in the main process BEFORE any test file is
 * loaded, which is exactly where the three decisions belong:
 *
 *   • a non-sandbox API base — or a shell that has declared live intent, or a
 *     credential that PAYPAL_CONTRACT_REQUIRED declared necessary and is not
 *     there — THROWS here, so the run dies before a client exists and before
 *     a single request is made;
 *   • no credentials prints the setup instructions ONCE, rather than once per
 *     test file, and the suite then reports skipped tests and exits 0;
 *   • a REQUIRED run proves the sandbox answers before any scenario starts.
 *     A run that was declared necessary and then failed to reach PayPal must
 *     not report that as twenty-odd step failures a reader has to diff: the
 *     prerequisite is named once, here, and the run stops.
 *
 * Nothing else happens here: the test file loads the same configuration for
 * itself (worker processes do not share this one's memory) through the same
 * pure function, so there is one rule and two readers of it.
 */

import {
  ContractConfigError,
  loadContractConfig,
  REQUIRED_OFF,
  REQUIRED_ON,
  REQUIRED_VAR,
  SETUP_INSTRUCTIONS,
  type ReadyContractConfig,
} from "./support/config";
import type { ContractClient } from "./support/exchange";
import { recordContractRunError } from "./support/report";
import { SandboxClient } from "./support/sandbox-client";

/** The sentence every required-mode refusal opens with. */
const DECLARED = `${REQUIRED_VAR}=${REQUIRED_ON} says this run must exercise PayPal's sandbox`;

/**
 * One round trip that proves the sandbox is there and the credentials are
 * accepted, or a refusal naming which of the two failed.
 *
 * The token exchange rather than a resource call, for two reasons: it creates
 * nothing in the account, and it is the prerequisite every scenario's first
 * step depends on, so a failure here is never a failure of the thing under
 * test. The client is a parameter rather than constructed inside, so
 * tests/unit/contract-config.test.ts can drive both outcomes with no network
 * (the credentialed run itself cannot be executed on demand).
 *
 * Never prints the response body: a refused token exchange echoes the
 * request, and the request is the credential (tests/contract/support/
 * sandbox-client.ts says the same, for the same reason).
 */
export async function assertSandboxReachable(
  client: ContractClient,
  apiBase: string,
): Promise<void> {
  try {
    const exchange = await client.send({
      method: "POST",
      path: "/v1/oauth2/token",
      auth: "basic",
      form: { grant_type: "client_credentials" },
    });
    if (exchange.status === 200) return;
    throw new ContractConfigError(
      `Refusing to continue: ${DECLARED}, and ${apiBase} answered ` +
        `${exchange.status} to the token exchange` +
        (exchange.debugId ? ` (paypal debug id ${exchange.debugId})` : "") +
        `. The missing prerequisite is a SANDBOX app whose credentials that ` +
        `account still accepts: check the pair at ` +
        `https://developer.paypal.com/dashboard, sandbox tab, and supply it ` +
        `as described by CONTRIBUTING.md, "PayPal sandbox contract suite".`,
    );
  } catch (error) {
    if (error instanceof ContractConfigError) throw error;
    // Anything else is the transport: DNS, TLS, a proxy, a timeout. The cause
    // carries the detail; the message carries what to do about it.
    throw new ContractConfigError(
      `Refusing to continue: ${DECLARED}, and ${apiBase} could not be ` +
        `reached (${error instanceof Error ? error.message : String(error)}). ` +
        `The missing prerequisite is network access to that host from this ` +
        `machine. Set ${REQUIRED_VAR}=${REQUIRED_OFF} to let the suite skip ` +
        `instead.`,
      { cause: error },
    );
  }
}

export default async function setup(): Promise<void> {
  try {
    const config = loadContractConfig(process.cwd(), process.env);
    if (!config.ready) {
      // Not a warning and not a failure: the suite is opt-in, and this is the
      // one place a developer finds out how to opt in. A run that declared
      // the sandbox necessary never arrives here: loadContractConfig threw.
      console.log(`\n${SETUP_INSTRUCTIONS}\n`);
      return;
    }
    announce(config);
    if (config.required) {
      await assertSandboxReachable(new SandboxClient(config), config.apiBase);
    }
  } catch (error) {
    // Rethrown immediately: this is the run's cause of death, and the only
    // thing added is a copy for contract-report.txt. Vitest ends a run whose
    // globalSetup threw with no modules, no failures and no reason recorded,
    // so without this the artifact a required run uploads would say "failed"
    // and nothing else.
    recordContractRunError(
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
}

function announce(config: ReadyContractConfig): void {
  console.log(
    `\nPayPal sandbox contract suite → ${config.apiBase}\n` +
      (config.required
        ? `  ${REQUIRED_VAR}=${REQUIRED_ON}: a skip is a failure on this run.\n`
        : "") +
      "  Creates products, plans, subscriptions and webhook endpoints named " +
      "emulator-contract-*.\n" +
      "  Webhooks are deleted and plans deactivated afterwards; products " +
      "cannot be deleted through the API.\n",
  );
}
