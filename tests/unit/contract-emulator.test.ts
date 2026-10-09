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
import { beforeAll, describe, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";

tempDataDir("contract-emulator", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

import { EmulatorClient } from "../contract/support/emulator-client";
import { runStep, ScenarioContext } from "../contract/support/scenario";
import { CONTRACT_SCENARIOS } from "../contract/support/scenarios";

const RUN_ID = "unit";

for (const scenario of CONTRACT_SCENARIOS) {
  describe(scenario.name, () => {
    const context = new ScenarioContext(RUN_ID, "emulator");
    let client: EmulatorClient;
    let aborted: string | null = null;

    // Waits for the cold import of the whole /api/mock route graph, which only
    // the first scenario's hook pays; the later ones hit the module cache.
    // Built lazily inside the first step, that import spent the step's own 5s
    // test budget, so "token exchange" timed out on a loaded machine while
    // every later step passed (#905). Measured under a parallel vitest run at
    // 0.8s to 2.6s inside the step before this change (load averages 126 to
    // 133) and 0.5s to 3.3s in this hook after it (123 to 143), against a step
    // of about 30ms once the client exists (#948). The hook gets its own
    // budget, so the test timeout goes back to timing the step.
    //
    // 30s, not vitest's 10s hook default: about 9x the slowest import
    // measured, so the default's 3x is not enough margin on a machine that is
    // busier still. The hook is async, so vitest really stops it at the
    // budget: the scenario fails with "Hook timed out" and its steps are
    // skipped. A time past 30s points at a hang or a regression in the
    // route's import graph, not at load.
    beforeAll(async () => {
      client = await EmulatorClient.create();
    }, 30_000);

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
          aborted = step.name;
          await runStep(scenario.name, step, client, context);
          aborted = null;
        },
      );
    }
  });
}
