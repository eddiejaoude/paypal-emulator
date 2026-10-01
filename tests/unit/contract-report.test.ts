/**
 * The contract run's own record — what `contract-report.txt` is allowed to
 * say, and what it may never contain.
 *
 * The credentialed suite cannot be executed on demand (it needs a sandbox app
 * and the network), so the renderer is driven here with a synthetic tally
 * instead. That is also the only way to exercise the two cases nobody wants
 * to reproduce for real: a run that died before it collected a single file,
 * and a drift note that arrived carrying a payer's email.
 *
 * Two properties, from both sides:
 *
 *   • the file is written on a GREEN run too, and says what was executed and
 *     what was skipped rather than implying a pass (#283);
 *   • nothing in it identifies a person or an account, however the value got
 *     into the run's output.
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { isRecord } from "@/lib/explorer/form";
import { gitSandboxEnv } from "../support/git-sandbox";
import {
  CONTRACT_REPORT_FILE,
  renderContractReport,
  type ContractModuleTally,
} from "../contract/support/report";

const SHA = "89ae17b974e143df4344d96c06dd75071a72e825";
const DATE = "2026-09-12T09:41:07.113Z";

const PASSING: ContractModuleTally = {
  file: "tests/contract/paypal-sandbox.contract.ts",
  scenariosExecuted: 5,
  scenariosSkipped: 0,
  stepsPassed: 24,
  stepsFailed: 0,
  stepsSkipped: 0,
};

function report(
  input: Partial<Parameters<typeof renderContractReport>[0]> = {},
): string {
  return renderContractReport({
    date: DATE,
    commit: SHA,
    outcome: "passed",
    modules: [PASSING],
    records: [],
    failures: [],
    runErrors: [],
    ...input,
  });
}

describe("a green run's report", () => {
  it("records the date, the commit and both scenario counts", () => {
    const text = report({
      modules: [
        PASSING,
        {
          ...PASSING,
          file: "b.contract.ts",
          scenariosExecuted: 1,
          scenariosSkipped: 3,
        },
      ],
    });

    expect(text).toContain(DATE);
    expect(text).toContain("Scenarios: 6 executed, 3 skipped");
    expect(text).toContain("tests/contract/paypal-sandbox.contract.ts");
    expect(text).toContain("b.contract.ts");
  });

  it("states the agreement when nothing was skipped and nothing failed", () => {
    expect(report()).toContain(
      "No drift recorded: on every executed step the sandbox and the " +
        "emulator agreed",
    );
  });

  // The boundary a credential-free run really produces: the data-directory
  // guards execute and pass while every sandbox scenario is skipped, so a
  // report that counted "1 executed, 0 failed" as agreement would announce a
  // comparison that never happened.
  it.each([
    ["a skipped scenario", { scenariosSkipped: 4 }],
    ["a skipped step", { stepsSkipped: 12 }],
    ["a failed step", { stepsFailed: 1 }],
  ])("withholds the agreement when the run had %s", (_what, partial) => {
    const text = report({ modules: [{ ...PASSING, ...partial }] });

    expect(text).not.toContain("No drift recorded");
    expect(text).toContain("(nothing recorded; the counts above say what ran)");
  });

  // The boundary the scrubber creates: a 40-character sha is exactly the
  // shape lib/scrub.ts removes as an opaque token, so the header is composed
  // after scrubbing. A report whose commit read [redacted] would be evidence
  // of nothing.
  it("keeps the commit sha, which is the shape the scrubber removes", () => {
    expect(report()).toContain(SHA);
  });

  it("names the drift the run recorded, rather than claiming agreement", () => {
    const text = report({
      records: ["Orders v2 → create: known emulator difference(s):\n  links"],
    });

    expect(text).toContain("known emulator difference(s)");
    expect(text).not.toContain("No drift recorded");
  });
});

describe("a run that proved nothing", () => {
  it("says no file was executed when the run died before collecting one", () => {
    const text = report({ modules: [], outcome: "failed" });

    expect(text).toContain("(no contract file was executed)");
    expect(text).toContain("Scenarios: 0 executed, 0 skipped");
    // The one sentence that must never appear on a run that compared nothing.
    expect(text).not.toContain("No drift recorded");
  });

  // The case the required gate creates: nothing ran, and the reason is the
  // only thing worth keeping. A report that said "failed" with no failures
  // would send its reader back to a CI log that has since rolled off.
  it("carries the refusal when the run never started", () => {
    const text = report({
      modules: [],
      outcome: "failed",
      runErrors: [
        "ContractConfigError: Refusing to skip: PAYPAL_CONTRACT_REQUIRED=1 " +
          "says this run must exercise PayPal's sandbox, and " +
          "PAYPAL_CONTRACT_CLIENT_ID is not set.",
      ],
    });

    expect(text).toContain("The run stopped for a reason outside the tests");
    expect(text).toContain("PAYPAL_CONTRACT_CLIENT_ID is not set");
  });

  it("leaves the section out when the run stopped for no such reason", () => {
    expect(report()).not.toContain("The run stopped for a reason");
  });

  it("says so when every scenario was skipped for want of credentials", () => {
    const text = report({
      modules: [
        {
          ...PASSING,
          scenariosExecuted: 0,
          scenariosSkipped: 5,
          stepsPassed: 0,
          stepsSkipped: 24,
        },
      ],
    });

    expect(text).toContain("(no scenario executed, so no comparison was made)");
    expect(text).toContain("Steps:     0 passed, 0 failed, 24 skipped");
  });

  it("points at the failures instead of claiming agreement", () => {
    const text = report({
      outcome: "failed",
      modules: [{ ...PASSING, stepsPassed: 2, stepsFailed: 1 }],
      failures: [
        { name: "Orders v2 > create", message: "expected 201 to be 200" },
      ],
    });

    expect(text).toContain("(nothing recorded; the counts above say what ran)");
    expect(text).not.toContain("No drift recorded");
    expect(text).toContain("Orders v2 > create");
    expect(text).toContain("expected 201 to be 200");
  });
});

describe("what the report may never carry", () => {
  // Every one of these has already been through
  // tests/contract/support/redact.ts by the time a message is built. This is
  // the second gate, and it is the one that has to hold when a field PayPal
  // adds next quarter walks past the first.
  it.each([
    ["a payer email", "payer.email_address is buyer@personal.example.com"],
    ["a bearer token", "authorization: Bearer A21AAF9xLongLivedTokenValue"],
    ["a client secret", 'client_secret: "ELtVxAjhT7cJimnz5NsxReTKSVfErNQF"'],
    ["a card number", "number 4032 0357 8998 3651 on the vaulted source"],
    ["a payer name", 'given_name: "Ada", surname: "Lovelace"'],
  ])("removes %s from a record the run printed", (_what, record) => {
    const text = report({ records: [record] });

    expect(text).toContain("[redacted]");
    for (const secret of [
      "buyer@personal.example.com",
      "A21AAF9xLongLivedTokenValue",
      "ELtVxAjhT7cJimnz5NsxReTKSVfErNQF",
      "4032 0357 8998 3651",
      "Lovelace",
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it("removes it from a failure message too, not only from a record", () => {
    const text = report({
      failures: [
        {
          name: "Orders v2 > create",
          message: "payer buyer@personal.example.com",
        },
      ],
    });

    expect(text).not.toContain("buyer@personal.example.com");
  });

  // Unbounded is the other way an artifact stops being readable: a scenario
  // that logged in a loop would otherwise turn a 4 kB report into a download.
  it("truncates a record that would not stop", () => {
    const text = report({ records: [`drift ${"loop ".repeat(4_000)}`] });

    expect(text).toContain("(truncated)");
    expect(text.length).toBeLessThan(10_000);
  });

  // The order of the two gates, which is the whole of this case: lib/scrub.ts
  // recognises an opaque token by length (40 characters), so cutting first
  // hands it a fragment no rule can match. 8,000 is MAX_RECORD_CHARS in
  // tests/contract/support/report.ts, and the number is in the title because
  // the case only means anything at that boundary.
  it("masks a token straddling the 8,000 character truncation boundary", () => {
    // Space-separated filler, so the only opaque run in the record is the
    // token, and it starts 16 characters before the cut. The tail keeps the
    // record over the cap once the token has become [redacted], so the case
    // proves the order without turning the bound off.
    const filler = "x ".repeat((8_000 - 16) / 2);
    const token = `A21AA${"g7Kq9zT2".repeat(7)}`;
    const text = report({
      records: [`${filler}${token} ${"y ".repeat(2_500)}`],
    });

    expect(text).not.toContain(token);
    // The fragment cutting first left behind: 16 characters with no key and
    // no scheme beside them, which no shape rule can catch.
    expect(text).not.toContain(token.slice(0, 16));
    expect(text).toContain("[redacted]");
    expect(text).toContain("(truncated)");
  });
});

// Checked against the real files, not a copy of the strings: a renamed
// constant would otherwise leave the Action uploading nothing (its
// `if-no-files-found: warn` says so quietly) and the artifact would be missed
// on exactly the run someone dispatched to get it.
//
// Both are asked of the thing that decides, not of the file's text (#536): a
// substring match passed with `if: always()` on a different step, or with the
// path surviving only in a comment, so the workflow is parsed and its upload
// step read, and git itself is asked whether the file is ignored.
describe("the file the run leaves behind", () => {
  const ROOT = resolve(__dirname, "../..");

  /** Every step of every job whose `uses` is the upload-artifact Action. */
  function uploadSteps(): Record<string, unknown>[] {
    const workflow: unknown = parse(
      readFileSync(resolve(ROOT, ".github/workflows/contract.yml"), "utf8"),
    );
    if (!isRecord(workflow) || !isRecord(workflow.jobs))
      throw new Error("contract.yml has no `jobs` mapping");
    return Object.values(workflow.jobs)
      .flatMap((job) =>
        isRecord(job) && Array.isArray(job.steps) ? job.steps : [],
      )
      .filter(isRecord)
      .filter(
        (step) =>
          typeof step.uses === "string" &&
          step.uses.startsWith("actions/upload-artifact@"),
      );
  }

  it("is the path the manual Action uploads, and it uploads it always", () => {
    // Picked out by artifact name, so a second upload step (a trace, a drift
    // file) does not fail a test that is about the report alone.
    const upload = uploadSteps().find(
      (step) => isRecord(step.with) && step.with.name === "contract-report",
    );

    expect(upload).toBeDefined();
    expect({
      if: upload?.if,
      path: isRecord(upload?.with) ? upload.with.path : undefined,
    }).toEqual({ if: "always()", path: CONTRACT_REPORT_FILE });
  });

  it("is ignored by git, so a local run cannot be committed", () => {
    // `--no-index` answers from the ignore rules alone, whatever the index a
    // hook hands this run holds. `--verbose` names the deciding rule, and it
    // exits 0 for a `!` negation too, so the rule is checked as well: it must
    // come from the committed `.gitignore`, not a local `info/exclude`.
    const check = spawnSync(
      "git",
      ["check-ignore", "--verbose", "--no-index", CONTRACT_REPORT_FILE],
      { cwd: ROOT, env: gitSandboxEnv(), encoding: "utf8" },
    );

    expect(check.status).toBe(0);
    const [source, , pattern = ""] = check.stdout.split(/[:\t]/);
    expect({ source, negated: pattern.startsWith("!") }).toEqual({
      source: ".gitignore",
      negated: false,
    });
  });
});
