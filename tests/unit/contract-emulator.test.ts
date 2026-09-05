/**
 * Every contract in the sandbox suite, run against the EMULATOR — offline, on
 * every pull request, with no credentials.
 *
 * This is the half of tests/contract/ that can run in CI. The scenarios are
 * the same objects the credentialed suite executes
 * (tests/contract/support/scenarios.ts), so there is exactly one definition of
 * "what PayPal's answer must look like" and both surfaces are held to it:
 *
 *   • here, so the emulator's side of every contract is a gate. An emulator
 *     change that breaks the shape an integration branches on fails on the
 *     PR that makes it, months before anyone runs the sandbox half.
 *   • in tests/contract/paypal-sandbox.contract.ts, where the same steps run
 *     against sandbox and the two answers are diffed.
 *
 * What this file CANNOT do is prove PayPal agrees. That needs credentials, and
 * a maintainer running `npm run test:contract`.
 *
 * Driven through the real /api/mock route, not the router underneath it — see
 * the note at the top of tests/contract/support/emulator-client.ts for why
 * (idempotent replay lives in the route).
 */
import { describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";

tempDataDir("contract-emulator", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

import { EmulatorClient } from "../contract/support/emulator-client";
import { runStep, ScenarioContext } from "../contract/support/scenario";
import { CONTRACT_SCENARIOS } from "../contract/support/scenarios";
import { normaliseExchange } from "../contract/support/drift";

const RUN_ID = "unit";

for (const scenario of CONTRACT_SCENARIOS) {
  describe(scenario.name, () => {
    const context = new ScenarioContext(RUN_ID, "emulator");
    let client: EmulatorClient | null = null;
    let aborted: string | null = null;

    for (const step of scenario.steps) {
      const skip = step.sandboxOnly;
      // A step the emulator does not serve is recorded as a skip WITH its
      // reason, so `vitest run` prints the emulator's deliberate gaps rather
      // than silently omitting them.
      it.skipIf(skip !== undefined)(
        skip === undefined ? step.name : `${step.name} — ${skip}`,
        async (testContext) => {
          if (aborted !== null) {
            testContext.skip(`earlier step failed: ${aborted}`);
            return;
          }
          client ??= await EmulatorClient.create();
          aborted = step.name;
          const exchange = await runStep(scenario.name, step, client, context);
          // The projection the drift diff compares must be computable for
          // every answer: an unparseable body would make the credentialed run
          // fail on the emulator's side for the wrong reason.
          expect(normaliseExchange(exchange).status).toBe(exchange.status);
          aborted = null;
        },
      );
    }
  });
}
