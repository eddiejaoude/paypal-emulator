/**
 * The credentialed run: every contract in tests/contract/support/scenarios.ts
 * against PayPal's sandbox AND against PayPal Emulator's emulator, then the diff.
 *
 * One vitest test per step, in order, so a failure names the call rather than
 * the scenario. Each test does three things:
 *
 *   1. sends the step to sandbox and asserts the contract;
 *   2. sends the same step to the emulator and asserts the SAME contract;
 *   3. compares the two answers and fails with a redacted, normalised diff
 *      when they disagree about anything an integration branches on.
 *
 * With no credentials every describe is skipped, the run exits 0, and
 * tests/contract/global-setup.ts has already printed how to turn it on. The
 * emulator half of the same scenarios runs on every pull request without
 * credentials — see tests/unit/contract-emulator.test.ts.
 *
 * ABORTING IS PER SURFACE, and that distinction is the difference between one
 * useful run and ten:
 *
 *   • a SANDBOX step failure aborts the scenario. Later steps need the ids it
 *     did not capture, and running them would print a page of "no earlier
 *     step captured planId" over the one real failure.
 *   • an EMULATOR step failure aborts only the comparison. The sandbox half
 *     keeps running and keeps asserting; each later step notes that the
 *     emulator chain is broken.
 *   • a DRIFT failure aborts nothing. Both contexts are intact, and the whole
 *     point of a credentialed run is to come back with EVERY difference —
 *     each retry to find the next one creates another undeletable product.
 */

import { afterAll, beforeAll, describe, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { loadContractConfig } from "./support/config";
import { assertNoDrift } from "./support/drift";
import { EmulatorClient } from "./support/emulator-client";
import { SandboxClient } from "./support/sandbox-client";
import {
  runCleanup,
  runStep,
  ScenarioContext,
  type ScenarioStep,
} from "./support/scenario";
import { CONTRACT_SCENARIOS } from "./support/scenarios";
import type { ContractClient, ContractExchange } from "./support/exchange";

// The emulator surface is PayPal Emulator itself, so it must run against a throwaway
// database, in offline mode, with no forward target. This call is early
// enough: nothing imported above reads the data directory, and the route
// arrives through EmulatorClient.create() in beforeAll. Belt and braces since
// #285, when lib/db stopped resolving its file path at module load and started
// resolving it per use.
tempDataDir("contract", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

const config = loadContractConfig(process.cwd(), process.env);

/**
 * One id per run, in every resource name and every `PayPal-Request-Id`. Short
 * enough to read in PayPal's dashboard, unique enough that two runs (a
 * developer's and the Action's) never collide on an idempotency key.
 */
const RUN_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

let sandbox: ContractClient | null = null;
let emulator: ContractClient | null = null;

beforeAll(async () => {
  if (!config.ready) return;
  sandbox = new SandboxClient(config);
  emulator = await EmulatorClient.create();
});

/**
 * The exchange as the comparison should see it: whole, or narrowed by the
 * step to the resource this run owns (see `compareSubject`).
 */
function subject(
  exchange: ContractExchange,
  step: ScenarioStep,
  context: ScenarioContext,
): ContractExchange {
  if (step.compareSubject === undefined) return exchange;
  return { ...exchange, body: step.compareSubject(exchange.body, context) };
}

for (const scenario of CONTRACT_SCENARIOS) {
  describe.skipIf(!config.ready)(scenario.name, () => {
    const sandboxContext = new ScenarioContext(RUN_ID, "sandbox");
    const emulatorContext = new ScenarioContext(RUN_ID, "emulator");
    /** The sandbox step that failed — every later step then skips. */
    let sandboxAborted: string | null = null;
    /** The emulator step that failed — later comparisons are skipped. */
    let emulatorAborted: string | null = null;

    afterAll(async () => {
      if (sandbox === null) return;
      const failures = await runCleanup(sandbox, sandboxContext);
      if (failures.length > 0) {
        console.warn(
          `\n${scenario.name}: cleanup left something behind in the sandbox ` +
            `account —\n  ${failures.join("\n  ")}\n`,
        );
      }
    });

    for (const step of scenario.steps) {
      it(step.name, async (testContext) => {
        if (sandboxAborted !== null) {
          testContext.skip(`earlier sandbox step failed: ${sandboxAborted}`);
          return;
        }
        if (sandbox === null || emulator === null) {
          throw new Error("the contract clients were never constructed");
        }

        let sandboxExchange: ContractExchange;
        try {
          sandboxExchange = await runStep(
            scenario.name,
            step,
            sandbox,
            sandboxContext,
          );
        } catch (error) {
          // The ids this step would have captured are gone, so nothing after
          // it can run against sandbox.
          sandboxAborted = step.name;
          throw error;
        }

        if (step.sandboxOnly !== undefined) return;
        if (emulatorAborted !== null) {
          console.warn(
            `\n${scenario.name} → ${step.name}: sandbox asserted, comparison ` +
              `skipped — the emulator chain broke at "${emulatorAborted}".`,
          );
          return;
        }

        let emulatorExchange: ContractExchange;
        try {
          emulatorExchange = await runStep(
            scenario.name,
            step,
            emulator,
            emulatorContext,
          );
        } catch (error) {
          emulatorAborted = step.name;
          throw error;
        }

        // Drift is reported and never aborts: one run, every difference.
        assertNoDrift(
          `${scenario.name} → ${step.name}`,
          step.knownDrift ?? [],
          subject(sandboxExchange, step, sandboxContext),
          subject(emulatorExchange, step, emulatorContext),
        );
      });
    }
  });
}
