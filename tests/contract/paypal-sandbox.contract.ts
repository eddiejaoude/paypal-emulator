/**
 * The credentialed run: every contract in tests/contract/support/scenarios.ts
 * against PayPal's sandbox AND against Studio's emulator, then the diff.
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
 * Steps run sequentially and share captured ids, so the first failure aborts
 * the rest of its scenario: the alternative is a page of "no earlier step
 * captured planId" noise hiding the one real failure.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { loadContractConfig } from "./support/config";
import { driftEntries, formatDrift } from "./support/drift";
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

// The emulator surface is Studio itself, and lib/db resolves its file path at
// module load — so the emulator must run against a throwaway database, in
// offline mode, with no forward target. Nothing imported above reads the data
// directory (the route is imported dynamically by EmulatorClient.create(),
// which beforeAll calls), so this call is early enough.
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
 * Fail on any difference the step has not already accounted for, and print
 * the known ones so a run's output still lists the emulator's outstanding
 * debts.
 */
function assertNoDrift(
  scenarioName: string,
  step: ScenarioStep,
  sandboxExchange: ContractExchange,
  emulatorExchange: ContractExchange,
): void {
  const entries = driftEntries(
    sandboxExchange,
    emulatorExchange,
    step.knownDrift ?? [],
  );
  if (entries.some((entry) => !entry.known)) {
    expect.fail(
      formatDrift(
        `${scenarioName} → ${step.name}`,
        sandboxExchange,
        emulatorExchange,
        entries,
      ),
    );
  }
  if (entries.length > 0) {
    console.warn(
      `\n${scenarioName} → ${step.name}: known emulator difference(s): ` +
        entries.map((entry) => entry.field).join(", "),
    );
  }
}

for (const scenario of CONTRACT_SCENARIOS) {
  describe.skipIf(!config.ready)(scenario.name, () => {
    const sandboxContext = new ScenarioContext(RUN_ID, "sandbox");
    const emulatorContext = new ScenarioContext(RUN_ID, "emulator");
    /** The step that failed, if one did — every later step then skips. */
    let aborted: string | null = null;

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
      it(step.name, async (context) => {
        if (aborted !== null) {
          context.skip(`earlier step failed: ${aborted}`);
          return;
        }
        if (sandbox === null || emulator === null) {
          throw new Error("the contract clients were never constructed");
        }

        aborted = step.name;
        const sandboxExchange = await runStep(
          scenario.name,
          step,
          sandbox,
          sandboxContext,
        );
        if (step.sandboxOnly === undefined) {
          const emulatorExchange = await runStep(
            scenario.name,
            step,
            emulator,
            emulatorContext,
          );
          assertNoDrift(scenario.name, step, sandboxExchange, emulatorExchange);
        }
        aborted = null;
      });
    }
  });
}
