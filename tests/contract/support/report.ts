/**
 * The run's own record, written on EVERY run — green, red or interrupted.
 *
 * The credentialed suite is dispatched by hand, rarely, and the thing anyone
 * wants afterwards is evidence: which scenarios really executed, which were
 * skipped, what the two surfaces disagreed about, and which commit it was all
 * true of. Until #283 the workflow kept none of that on a passing run: stdout
 * was piped into a file that was uploaded `if: failure()`, so a successful
 * comparison threw its own proof away, and a run that skipped everything for
 * want of credentials looked exactly like one that passed.
 *
 * Why a Vitest reporter rather than a writer the scenarios call: the run
 * ALREADY produces all of this. Task results carry the executed/skipped/
 * failed counts, an undeclared difference is a test failure whose message is
 * `formatDrift`'s, and a declared one is the `console.warn` `assertNoDrift`
 * emits from a passing test (which is why the suite runs the verbose
 * reporter). A second mechanism would be a second source of truth, and the
 * two would disagree on the run that mattered.
 *
 * Why the repository root rather than test-results/: Playwright owns that
 * directory and empties it at the start of every e2e run, and this report is
 * the one artifact that has to survive being looked at later. The root file
 * is the path the workflow already published, it is gitignored beside
 * .env.contract.local, and `npm run test:contract` prints where it went.
 *
 * What may be in it: no credential, and nothing that identifies a person.
 * Every line the run contributes has already been through
 * tests/contract/support/redact.ts (lib/redact.ts by key, then lib/scrub.ts
 * by shape) before it reached a message, and this module runs `scrub` over it
 * once more on the way to disk — in full, ahead of the length cap, so the cut
 * cannot hand a sliced token back unmasked — because a report is an upload
 * and an upload is read by whoever downloads it. An ACCOUNT identifier can be
 * in it: neither gate masks `merchant_id` or `payer_id`, so the footer the
 * file ends with says as much rather than promising otherwise. The header is
 * composed here, from counts and a commit sha, so it is deliberately NOT
 * scrubbed: a 40-character sha is exactly the shape `scrub` removes as an
 * opaque token.
 */

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Reporter } from "vitest/node";
import { scrub } from "@/lib/scrub";

/** Written to the repository root, and gitignored there. */
export const CONTRACT_REPORT_FILE = "contract-report.txt";

/**
 * How many console records the report keeps, and how long each may be.
 *
 * A bound rather than trust: the suite's own output is small, but a scenario
 * that logs in a loop would otherwise turn an artifact into a download.
 */
const MAX_RECORDS = 200;
const MAX_RECORD_CHARS = 8_000;

/**
 * Refusals that happen before a test exists, on their way into the report.
 *
 * Vitest hands `onTestRunEnd` the errors it collected DURING the run, and a
 * globalSetup that throws is not one of them: it escapes before any of that
 * bookkeeping, so the run ends with no modules, no failures and no stated
 * reason. That is exactly the shape a required run takes when the credentials
 * are missing, and "failed, nothing to see" is the artifact nobody can act on.
 *
 * Stashed on `globalThis` rather than held in this module, for the reason
 * app/api/mock/[...path]/route.ts stashes its idempotency cache there: the
 * setup module and the reporter are loaded through different specifiers, and
 * one module instance each is an assumption, not a guarantee.
 */
const stash = globalThis as typeof globalThis & {
  __paypalEmulatorContractRunErrors?: string[];
};

export function recordContractRunError(message: string): void {
  (stash.__paypalEmulatorContractRunErrors ??= []).push(message);
}

/** One contract file's tally, as the reporter counted it. */
export interface ContractModuleTally {
  /** Repo-relative path, e.g. `tests/contract/paypal-sandbox.contract.ts`. */
  file: string;
  /** Top-level `describe` blocks: one per scenario. */
  scenariosExecuted: number;
  scenariosSkipped: number;
  /** Steps, which are the tests inside them. */
  stepsPassed: number;
  stepsFailed: number;
  stepsSkipped: number;
}

/** A failing step, as the report names it. */
export interface ContractFailure {
  /** `scenario > step`, from the task tree. */
  name: string;
  /** The failure message, which for drift is `formatDrift`'s output. */
  message: string;
}

export interface ContractReportInput {
  /** ISO 8601, UTC. */
  date: string;
  /** The commit the run was made from, or "unknown". */
  commit: string;
  /** Vitest's own word for how the run ended. */
  outcome: string;
  modules: readonly ContractModuleTally[];
  /** Console output the scenarios produced: known drift, cleanup residue. */
  records: readonly string[];
  failures: readonly ContractFailure[];
  /**
   * Errors that killed the run outside a test: the configuration refusals
   * global setup throws, an unhandled rejection. Without them a run that
   * refused to start reads as "failed, no failures", and the reason a
   * required run stopped is the one line its reader needs.
   */
  runErrors: readonly string[];
}

function total(
  modules: readonly ContractModuleTally[],
  field: Exclude<keyof ContractModuleTally, "file">,
): number {
  return modules.reduce((sum, tally) => sum + tally[field], 0);
}

/**
 * The report, as text.
 *
 * Pure, and exported for tests/unit/contract-report.test.ts: the credentialed
 * run cannot be executed on demand, so a synthetic tally is the only way to
 * know the file says what it promises.
 */
export function renderContractReport(input: ContractReportInput): string {
  const executed = total(input.modules, "scenariosExecuted");
  const skipped = total(input.modules, "scenariosSkipped");
  const lines = [
    "PayPal sandbox contract report",
    "==============================",
    "",
    `Date:      ${input.date}`,
    `Commit:    ${input.commit}`,
    `Outcome:   ${input.outcome}`,
    `Scenarios: ${executed} executed, ${skipped} skipped`,
    `Steps:     ${total(input.modules, "stepsPassed")} passed, ` +
      `${total(input.modules, "stepsFailed")} failed, ` +
      `${total(input.modules, "stepsSkipped")} skipped`,
    "",
    "Per file",
  ];

  if (input.modules.length === 0) {
    // A run that died in global setup (a refused host, a required run with no
    // credentials) collects no module at all, and the report has to say that
    // rather than imply an empty pass.
    lines.push("  (no contract file was executed)");
  }
  for (const tally of input.modules) {
    lines.push(
      `  ${tally.file}`,
      `    scenarios: ${tally.scenariosExecuted} executed, ` +
        `${tally.scenariosSkipped} skipped`,
      `    steps:     ${tally.stepsPassed} passed, ` +
        `${tally.stepsFailed} failed, ${tally.stepsSkipped} skipped`,
    );
  }

  lines.push("", "Drift and notes recorded by the run");
  if (input.records.length === 0) {
    // The agreement sentence is the whole point of keeping a report on a
    // green run, so it may only be written when the run earned every word of
    // it. One skipped scenario is enough to withhold it: a credential-free
    // run still EXECUTES tests/contract/data-dir-guards.contract.ts, and a
    // reader who skims this section would otherwise take three passing guard
    // assertions as PayPal agreeing with the emulator.
    const complete =
      executed > 0 &&
      skipped === 0 &&
      input.failures.length === 0 &&
      total(input.modules, "stepsFailed") === 0 &&
      total(input.modules, "stepsSkipped") === 0;
    lines.push(
      complete
        ? "  No drift recorded: on every executed step the sandbox and " +
            "the emulator agreed on status, keys, error name, error " +
            "details and links."
        : executed === 0
          ? "  (no scenario executed, so no comparison was made)"
          : "  (nothing recorded; the counts above say what ran)",
    );
  }
  for (const record of input.records) {
    lines.push(block(record));
  }

  lines.push("", "Failures");
  if (input.failures.length === 0) lines.push("  (none)");
  for (const failure of input.failures) {
    lines.push(`  ${failure.name}`, block(failure.message));
  }

  if (input.runErrors.length > 0) {
    lines.push("", "The run stopped for a reason outside the tests");
    for (const error of input.runErrors) lines.push(block(error));
  }

  lines.push(
    "",
    "Safe to attach to an issue: every line the run contributed is redacted " +
      "by key (lib/redact.ts) and by shape (lib/scrub.ts) before it is " +
      "printed, and scrubbed in full again on the way into this file, before " +
      "it is truncated rather than after, so a secret straddling the 8,000 " +
      "character cut cannot survive as a fragment. No credential, no payer " +
      "email, no payer name, no card number. Sandbox account identifiers are " +
      "a different matter: neither gate masks merchant_id or payer_id, so a " +
      "printed body may name the account the run used.",
    "",
  );
  return lines.join("\n");
}

/**
 * One record the run produced, as it is safe to keep: scrubbed, then
 * bounded, and indented so a multi-line drift note stays one block under its
 * heading.
 *
 * Scrub BEFORE the cut, never after. lib/scrub.ts recognises an opaque token
 * by length (`LONG_OPAQUE` needs 40 characters), so a token straddling the
 * cut would reach the scrubber as a fragment too short for any rule to
 * match: 7,985 characters of drift note followed by a 60-character access
 * token used to leave the token's first 15 characters in the file. This way
 * the cut can only ever slice text the scrubber has already seen, and the cap
 * counts the characters a reader actually downloads.
 */
function block(text: string): string {
  const scrubbed = scrub(text);
  const bounded =
    scrubbed.length <= MAX_RECORD_CHARS
      ? scrubbed
      : `${scrubbed.slice(0, MAX_RECORD_CHARS)}… (truncated)`;
  return bounded
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");
}

/**
 * The commit this run is evidence for.
 *
 * `git` first, because the checkout is the truth on a developer's machine and
 * in the Action alike; GITHUB_SHA only when there is no git to ask, which is
 * a tarball or a container rather than a clone. "unknown" rather than a throw:
 * a report with no sha still carries the drift results, and a run that passed
 * must not be failed by its own bookkeeping.
 */
function commitSha(): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return (process.env.GITHUB_SHA ?? "").trim() || "unknown";
  }
}

type TestRunEnd = Parameters<NonNullable<Reporter["onTestRunEnd"]>>;
type ConsoleLog = Parameters<NonNullable<Reporter["onUserConsoleLog"]>>[0];

/**
 * The reporter itself: collect what the run says, write the file when it
 * ends.
 *
 * Registered in vitest.contract.config.mts beside the verbose reporter, which
 * keeps the terminal exactly as it was. Reporters run in the main process, so
 * this is also the one place in the suite where reading `git` and writing to
 * the repository root is not a data-directory violation: the worker guards
 * (tests/setup.ts) exist to stop a TEST touching local state.
 */
export default class ContractReportReporter implements Reporter {
  private readonly records: string[] = [];
  private dropped = 0;

  onUserConsoleLog(log: ConsoleLog): void {
    if (this.records.length >= MAX_RECORDS) {
      this.dropped += 1;
      return;
    }
    const content = log.content.trim();
    if (content !== "") this.records.push(content);
  }

  onTestRunEnd(
    modules: TestRunEnd[0],
    unhandledErrors: TestRunEnd[1],
    reason: TestRunEnd[2],
  ): void {
    const failures: ContractFailure[] = [];
    const tallies: ContractModuleTally[] = [];

    for (const contractFile of modules) {
      const tally: ContractModuleTally = {
        file: contractFile.relativeModuleId,
        scenariosExecuted: 0,
        scenariosSkipped: 0,
        stepsPassed: 0,
        stepsFailed: 0,
        stepsSkipped: 0,
      };
      for (const scenario of contractFile.children.suites()) {
        if (scenario.state() === "skipped") tally.scenariosSkipped += 1;
        else tally.scenariosExecuted += 1;
      }
      for (const step of contractFile.children.allTests()) {
        const result = step.result();
        if (result.state === "passed") tally.stepsPassed += 1;
        else if (result.state === "failed") tally.stepsFailed += 1;
        else tally.stepsSkipped += 1;
        for (const error of result.errors ?? []) {
          failures.push({ name: step.fullName, message: error.message });
        }
      }
      tallies.push(tally);
    }

    const records = [...this.records];
    if (this.dropped > 0) {
      records.push(`(${this.dropped} further console records were dropped)`);
    }

    const text = renderContractReport({
      date: new Date().toISOString(),
      commit: commitSha(),
      outcome: reason,
      modules: tallies,
      records,
      failures,
      runErrors: [
        ...(stash.__paypalEmulatorContractRunErrors ?? []),
        ...unhandledErrors.map((error) => error.message),
      ],
    });
    const path = join(process.cwd(), CONTRACT_REPORT_FILE);
    writeFileSync(path, text);
    console.log(`\nContract report written to ${CONTRACT_REPORT_FILE}\n`);
  }
}
