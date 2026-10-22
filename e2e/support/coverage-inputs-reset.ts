import type { Reporter } from "@playwright/test/reporter";
import { resetE2eCoverageInputs } from "../../scripts/coverage-e2e.mjs";

/**
 * Starts every COVERAGE=1 run without the previous run's coverage inputs
 * (#1007).
 *
 * scripts/coverage-e2e.mjs refuses a run whose inputs are incomplete, and it
 * can only say so about inputs this run wrote: the server dumps, the browser
 * ledger and monocart's cache all only ever gain files. Wiped only by the
 * `pretest:e2e:coverage` npm script, they survived any other `COVERAGE=1
 * playwright test`, which then passed the server check on the last full
 * run's dumps, or mixed a stale population with a fresh one after a red run.
 *
 * A reporter because its constructor is the hook that runs once, in the
 * runner, before any webServer boots; the config itself is loaded again by
 * every worker, mid-run. Listed after orphan-reaper in playwright.config.ts,
 * because the servers that one stops flush a dump into these directories as
 * they exit, and before them would leave those dumps behind.
 *
 * Off unless COVERAGE=1, like the fixture and the servers' NODE_V8_COVERAGE.
 */
class CoverageInputsReset implements Reporter {
  constructor(options: { root?: string }) {
    if (process.env.COVERAGE !== "1") return;
    // `--list` starts no server and runs no test, so it writes no input and
    // must not delete the ones a real run left for the report step.
    if (process.argv.includes("--list")) return;
    if (typeof options.root !== "string") {
      throw new Error(
        "coverage-inputs-reset: the reporter needs `{ root }`, the repository root the servers write their dumps under (playwright.config.ts).",
      );
    }
    resetE2eCoverageInputs(options.root);
  }
}

export default CoverageInputsReset;
