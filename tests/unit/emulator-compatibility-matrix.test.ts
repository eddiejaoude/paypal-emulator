/**
 * The compatibility evidence matrix (lib/emulator/compatibility-matrix.ts),
 * held to the three things a reader cannot check by reading it.
 *
 * 1. The bijection with the router, in both directions, in the spirit of the
 *    census at tests/unit/emulator-openapi.test.ts and the replay table's
 *    guard beside it. An operation the router serves and the matrix omits is
 *    an operation a reader would take for unserved, and a matrix row for an
 *    operation the router does not serve is a claim about nothing. One
 *    direction is asked of the hand-maintained route list (which both censuses
 *    already read), the other of the router itself: every row's path is
 *    dispatched and an answer of "No mock handler" fails.
 *
 * 2. The derived cells, against what they are derived FROM. The validation
 *    column is `findOperation`, so a row claiming to be ungated while the
 *    vendored slices resolve it fails here rather than printing a reason that
 *    is not true.
 *
 * 3. The contract-scenario column, against tests/contract/support/scenarios.ts
 *    itself: every step's path is resolved to a row, so a scenario that grows
 *    a call the matrix does not credit fails, and a row crediting a scenario
 *    no step reaches fails too. lib/ cannot import the scenarios (they pull in
 *    vitest), which is exactly why the check lives here. The same holds
 *    lib/emulator/known-drift.ts, whose records name a step, a scenario and an
 *    operation the dashboard's sandbox comparison cites.
 *
 * And the rendering rule the issue asked for, which is cheap to state and
 * easy to lose: every cell renders as words. No blank, no dash, missing
 * evidence reads `not verified`, and no backtick prints as text or marks an
 * empty span (#725).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { gitSandboxEnv, initSandboxRepo } from "../support/git-sandbox";
import { tempDataDir } from "../support/temp-data-dir";
import {
  COMPATIBILITY_MATRIX,
  MATRIX_BY_FAMILY,
  MATRIX_COLUMNS,
  MATRIX_FAMILIES,
  MATRIX_TALLY,
  NOT_VERIFIED,
  cellSpans,
  matrixCells,
  matrixRowFor,
  type MatrixRow,
} from "@/lib/emulator/compatibility-matrix";
import { findOperation } from "@/lib/emulator/openapi";
import { asObject, type EmulatorResponse } from "@/lib/emulator/wire";
import type * as RouterModule from "@/lib/emulator/handlers/router";
import { HAND_MAINTAINED_ROUTES } from "../support/hand-maintained-routes";
import { KNOWN_DRIFT, knownDriftFor } from "@/lib/emulator/known-drift";
import { CONTRACT_SCENARIOS } from "../contract/support/scenarios";
import { ScenarioContext } from "../contract/support/scenario";
import type { ScenarioStep } from "../contract/support/scenario";

/**
 * The history a squash merge keeps. Not HEAD: on a pull request branch, and
 * on CI's merge commit, HEAD reaches the branch's own commits, which the
 * squash merge drops. That is how c2971cc got in: #421 cited a commit on its
 * own branch, which passed every gate and then broke main (review of #1472).
 * The pre-push gate fetches and verifies this ref, and ci.yml's checkout has
 * it from the same full fetch that brings the tags.
 */
const CITATION_BASE = "refs/remotes/origin/main";

/**
 * Whether `commit` is in the history every clone of `main` downloads:
 * reachable from CITATION_BASE, or from a
 * tag matching `refs/tags/evidence/*`, the pattern the "Protect evidence tags"
 * ruleset keeps from being deleted or moved. `*` stops at a slash in both
 * for-each-ref and the ruleset, so a nested `evidence/a/b` tag, which the
 * ruleset does not protect, does not count. An object that is merely present
 * is not enough. A squash-merged branch's commit survives in the clone that
 * made it and in no other, so `git cat-file -e` passed on the maintainer's
 * machine and failed in every fresh clone and in CI (#1447).
 */
function citable(
  commit: string,
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): boolean {
  const git = (...args: string[]) =>
    spawnSync("git", args, { ...options, encoding: "utf8" });
  const target = `${commit}^{commit}`;
  if (git("merge-base", "--is-ancestor", target, CITATION_BASE).status === 0)
    return true;
  const tags = git(
    "for-each-ref",
    "--contains",
    target,
    "--format=%(refname)",
    "refs/tags/evidence/*",
  );
  return tags.status === 0 && tags.stdout.trim() !== "";
}

// The dispatch sweep below reaches the store, so the file runs against a
// throwaway data dir rather than the developer's own.
tempDataDir("compatibility-matrix", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let router: typeof RouterModule;

beforeAll(async () => {
  // Deferred so the temp data dir above is in place before the router can
  // reach a store path, which is what every store-backed unit file here does.
  router = await import("@/lib/emulator/handlers/router");
});

/**
 * The router's "this path reaches no handler" answer, as a caller meets it: a
 * 404 whose message names no resource. Every handler 404 names one ("Order
 * ORD-1 not found"), so the two are distinguishable without reading the
 * router's source.
 */
function isRouterMiss(answer: EmulatorResponse): boolean {
  const message = asObject(answer.body).message;
  return (
    answer.status === 404 &&
    typeof message === "string" &&
    message.startsWith("No mock handler")
  );
}

function operationOf(route: {
  method: string;
  segments: readonly string[];
}): string {
  return `${route.method} /${route.segments.join("/")}`;
}

describe("the matrix's bijection with the router", () => {
  it("gives every operation the router serves a row", () => {
    const missing = HAND_MAINTAINED_ROUTES.filter(
      (route) => matrixRowFor(route.method, route.segments) === null,
    ).map(operationOf);
    // An operation with no row is an operation a reader takes for unserved,
    // because the matrix is what says which ones are served.
    expect(missing).toEqual([]);
  });

  it("names an operation the router serves in every row, and names it once", () => {
    // The other direction, and the reason the count is checked beside it: two
    // rows that overlap both "match a route", and `matrixRowFor` stops at the
    // first, so the second would be a row nothing can reach.
    const unreachable = COMPATIBILITY_MATRIX.filter(
      (row) =>
        !HAND_MAINTAINED_ROUTES.some(
          (route) => matrixRowFor(route.method, route.segments) === row,
        ),
    ).map((row) => row.operation);

    expect(unreachable, "row matches no route the router serves").toEqual([]);
    expect(COMPATIBILITY_MATRIX).toHaveLength(HAND_MAINTAINED_ROUTES.length);
  });

  it("names a path the router really serves in every row", async () => {
    // The check above asks a list somebody typed; this one asks the router.
    // Braced segments stay literal, so a handler that does run answers
    // RESOURCE_NOT_FOUND for `{id}` instead of doing anything: the sweep
    // creates no order, no payout and no webhook, and the one call that
    // succeeds (the invoice number) mints it in a throwaway data dir.
    const unserved: string[] = [];
    for (const row of COMPATIBILITY_MATRIX) {
      const answer = await router.handleEmulatorRequest(
        row.method,
        [...row.segments],
        {},
      );
      if (isRouterMiss(answer)) unserved.push(row.operation);
    }
    expect(unserved, "row names a path the router does not serve").toEqual([]);

    // The control. Without it, anything that answered before dispatch would
    // make the sweep above pass while proving nothing.
    expect(
      isRouterMiss(
        await router.handleEmulatorRequest(
          "POST",
          ["v9", "not", "a", "thing"],
          {},
        ),
      ),
    ).toBe(true);
  });

  it("resolves nothing for a path the router does not serve", () => {
    expect(matrixRowFor("POST", ["v9", "not", "a", "thing"])).toBeNull();
    // Method is part of the identity: the matrix has a GET for this path and
    // no PUT, and a row must not answer for a verb it does not describe.
    expect(
      matrixRowFor("PUT", ["v2", "payments", "captures", "CAP-1"]),
    ).toBeNull();
    expect(
      matrixRowFor("get", ["v2", "payments", "captures", "CAP-1"]),
    ).not.toBeNull();
  });
});

describe("the cells the matrix derives", () => {
  it("reads the validation column off the vendored slices, not off the row", () => {
    for (const row of COMPATIBILITY_MATRIX) {
      const gated = findOperation(row.method, [...row.segments]) !== null;
      expect(
        row.validation === "vendored-openapi",
        `${row.operation} — vendored: ${gated}, row says ${row.validation}`,
      ).toBe(gated);
      // And the row's own declaration has to agree, because its `why` is the
      // sentence the page prints beside the column.
      expect(row.ungated === null, row.operation).toBe(gated);
      if (row.ungated !== null) {
        expect(row.ungated.why.length, row.operation).toBeGreaterThan(0);
      }
    }
    // A census that went all one way would satisfy the loop and say nothing.
    expect(MATRIX_TALLY.vendored).toBeGreaterThan(0);
    expect(MATRIX_TALLY.handwritten).toBeGreaterThan(0);
    expect(MATRIX_TALLY.unvalidated).toBeGreaterThan(0);
    expect(
      MATRIX_TALLY.vendored +
        MATRIX_TALLY.handwritten +
        MATRIX_TALLY.unvalidated,
    ).toBe(MATRIX_TALLY.operations);
  });

  it("credits the replay table for the differences it already holds", () => {
    // The orders create is documented end to end, so nothing about its replay
    // is a difference from PayPal; the patch beside it is approximated in all
    // three facets, and the matrix says so without a second copy of the
    // reasoning.
    const create = matrixRowFor("POST", ["v2", "checkout", "orders"]);
    const patch = matrixRowFor("PATCH", ["v2", "checkout", "orders", "ORD-1"]);
    expect(create?.differences.join(" ")).not.toContain("PayPal-Request-Id");
    expect(patch?.differences.join(" ")).toContain(
      "replay answers a status, body and window PayPal does not document",
    );
    // A GET cannot carry a request id at all, so it cannot carry that row.
    const read = matrixRowFor("GET", ["v2", "checkout", "orders", "ORD-1"]);
    expect(read?.differences.join(" ")).not.toContain("PayPal-Request-Id");
  });

  it("records CHECKOUT.ORDER.COMPLETED on the two orders rows that send it, and no other", () => {
    // #1267: sent after every completed order capture, where PayPal
    // documents it for marketplaces and platforms only.
    const sending = [
      matrixRowFor("POST", ["v2", "checkout", "orders"]),
      matrixRowFor("POST", ["v2", "checkout", "orders", "ORD-1", "capture"]),
    ];
    for (const row of sending) {
      expect(row?.differences.join(" "), row?.operation).toContain(
        "sends CHECKOUT.ORDER.COMPLETED after PAYMENT.CAPTURE.COMPLETED",
      );
    }
    // An authorization's capture is Payments v2 and does not send it.
    const others = COMPATIBILITY_MATRIX.filter((row) => !sending.includes(row));
    for (const row of others) {
      expect(row.differences.join(" "), row.operation).not.toContain(
        "CHECKOUT.ORDER.COMPLETED",
      );
    }
  });

  it("groups every row under a family, and leaves no family empty", () => {
    expect(MATRIX_BY_FAMILY.map(({ family }) => family)).toEqual([
      ...MATRIX_FAMILIES,
    ]);
    for (const { family, rows } of MATRIX_BY_FAMILY) {
      expect(rows.length, `${family} has no rows`).toBeGreaterThan(0);
    }
    expect(
      MATRIX_BY_FAMILY.reduce((sum, { rows }) => sum + rows.length, 0),
    ).toBe(COMPATIBILITY_MATRIX.length);
  });
});

describe("the contract-scenario column", () => {
  const NAMES: readonly string[] = CONTRACT_SCENARIOS.map(
    (scenario) => scenario.name,
  );

  /**
   * A step's request, with the ids earlier steps would have captured stood in
   * for. A step asks for a label by name and fails when nothing set it, and
   * the failure names the label, so seeding on demand needs no second list of
   * labels to fall out of date. Only the path SHAPE is read here, so the
   * stand-in value never matters.
   */
  async function pathOf(
    step: Pick<ScenarioStep, "request">,
  ): Promise<{ method: string; segments: string[] }> {
    const context = new ScenarioContext("matrix-guard", "sandbox");
    for (let attempt = 0; attempt <= 24; attempt += 1) {
      try {
        const { method, path } = await step.request(context);
        return {
          method,
          segments: (path.split("?")[0] ?? "").split("/").filter(Boolean),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        const label = /asked for "([^"]+)"/.exec(message)?.[1];
        if (label === undefined) throw error;
        context.set(label, "STAND-IN-1");
      }
    }
    throw new Error("a contract step asked for more than 24 captured ids");
  }

  it("names the scenarios that exist, and only those", () => {
    const cited = new Set(COMPATIBILITY_MATRIX.flatMap((row) => row.scenarios));
    for (const name of cited) {
      expect(NAMES, `no contract scenario is called "${name}"`).toContain(name);
    }
    // Every scenario reaches the emulator somewhere, so every one of them is
    // cited by some row: a scenario nothing credits is a column that stopped
    // being read.
    for (const name of NAMES) {
      expect([...cited], `nothing credits "${name}"`).toContain(name);
    }
  });

  it("credits every operation a contract step calls", async () => {
    const reached = new Map<string, Set<string>>();
    for (const scenario of CONTRACT_SCENARIOS) {
      for (const step of scenario.steps) {
        const { method, segments } = await pathOf(step);
        const row = matrixRowFor(method, segments);
        if (row === null) {
          // A step the emulator cannot serve must say so on the step. The
          // event-type catalogue and `simulate-event` are the two: PayPal
          // publishes them, PayPal Emulator serves neither, and both carry a reason.
          expect(
            step.sandboxOnly,
            `${method} /${segments.join("/")} in "${scenario.name}" reaches no matrix row`,
          ).toBeDefined();
          continue;
        }
        const names = reached.get(row.operation) ?? new Set<string>();
        names.add(scenario.name);
        reached.set(row.operation, names);
      }
    }

    // Both directions, row by row, so a failure names the operation.
    for (const row of COMPATIBILITY_MATRIX) {
      expect(
        [...(reached.get(row.operation) ?? [])].sort(),
        row.operation,
      ).toEqual([...row.scenarios].sort());
    }
    expect(reached.size).toBe(MATRIX_TALLY.covered);
  });

  it("records the drift the steps record, field for field", async () => {
    const drifted = new Map<string, Set<string>>();
    for (const scenario of CONTRACT_SCENARIOS) {
      for (const step of scenario.steps) {
        if (step.knownDrift === undefined) continue;
        const { method, segments } = await pathOf(step);
        const row = matrixRowFor(method, segments);
        if (row === null) continue;
        const fields = drifted.get(row.operation) ?? new Set<string>();
        for (const entry of step.knownDrift) fields.add(entry.field);
        drifted.set(row.operation, fields);
      }
    }
    // The suite records drift on several operations, and the matrix is where
    // a reader looking at one of them would expect to be told.
    expect(drifted.size).toBeGreaterThan(0);
    for (const row of COMPATIBILITY_MATRIX) {
      expect(
        [...(drifted.get(row.operation) ?? [])].sort(),
        row.operation,
      ).toEqual([...row.driftFields].sort());
    }
  });

  // lib/emulator/known-drift.ts holds the entries the steps read back, and
  // cites a scenario and an operation for each that the suite itself never
  // reads. The dashboard's comparison (#358) trusts both, so both are held to
  // the steps here, in both directions.
  it("cites the step, scenario and operation each known-drift record belongs to", async () => {
    const steps = CONTRACT_SCENARIOS.flatMap((scenario) =>
      scenario.steps.map((step) => ({ scenario: scenario.name, step })),
    );
    const names = steps.map(({ step }) => step.name);
    // `knownDriftFor` looks a step up by name alone.
    expect(new Set(names).size).toBe(names.length);

    for (const record of KNOWN_DRIFT) {
      const owner = steps.find(({ step }) => step.name === record.step);
      expect(owner, `no step is called "${record.step}"`).toBeDefined();
      if (owner === undefined) continue;
      expect(owner.scenario, record.step).toBe(record.scenario);
      expect(owner.step.knownDrift, record.step).toBe(record.entries);
      const { method, segments } = await pathOf(owner.step);
      expect(matrixRowFor(method, segments)?.operation, record.step).toBe(
        record.operation,
      );
    }

    const carrying = steps.filter(({ step }) => step.knownDrift !== undefined);
    expect(carrying.map(({ step }) => step.name).sort()).toEqual(
      KNOWN_DRIFT.map((record) => record.step).sort(),
    );
  });

  it("refuses a step name no known-drift record carries", () => {
    expect(() => knownDriftFor("a step nobody wrote")).toThrow(
      'No known-drift record names the step "a step nobody wrote"',
    );
  });

  it("explains a covered operation that no run has compared", () => {
    // Coverage without a comparison is the interesting state: the scenario
    // exists, so the absence is about the RUN, and an unexplained absence
    // reads as an oversight.
    for (const row of COMPATIBILITY_MATRIX) {
      if (row.scenarios.length === 0 || row.sandbox.kind === "compared") {
        continue;
      }
      expect(
        row.sandbox.why,
        `${row.operation} is covered but not compared`,
      ).not.toBeNull();
    }
  });
});

describe("the sandbox comparison column", () => {
  it("cites a commit and an ISO date that could be one", () => {
    const today = new Date().toISOString().slice(0, 10);
    for (const row of COMPATIBILITY_MATRIX) {
      if (row.sandbox.kind !== "compared") continue;
      expect(row.sandbox.commit, row.operation).toMatch(/^[0-9a-f]{7}$/);
      expect(row.sandbox.date, row.operation).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      // A run cannot be evidence from the future.
      expect(
        row.sandbox.date <= today,
        `${row.operation} cites ${row.sandbox.date}`,
      ).toBe(true);
      expect(row.sandbox.what.length, row.operation).toBeGreaterThan(0);
    }
    expect(MATRIX_TALLY.compared).toBeGreaterThan(0);
  });

  it("cites runs every clone of this repository has", () => {
    // The cell's CONTENT is a human's reading of a transcript and nothing can
    // check it, but whether a clone can reach the commit is checkable, and a
    // record nobody can go and read is the first way this column rots. A
    // shallow clone would answer "missing" for every commit, and a clone with
    // no origin/main has no base to ask, so both are refused by name rather
    // than allowed to pass as evidence. The pre-push gate refuses a missing
    // origin/main the same way.
    const shallow = execFileSync("git", [
      "rev-parse",
      "--is-shallow-repository",
    ])
      .toString()
      .trim();
    expect(
      shallow,
      "this check needs full history: clone without --depth, or set " +
        "fetch-depth: 0 the way ci.yml's checks and coverage jobs do",
    ).toBe("false");
    expect(
      spawnSync("git", ["rev-parse", "--verify", "--quiet", CITATION_BASE])
        .status,
      `this check needs ${CITATION_BASE}: run ` +
        "`git fetch origin +refs/heads/main:refs/remotes/origin/main`",
    ).toBe(0);

    const cited = new Set(
      COMPATIBILITY_MATRIX.filter((row) => row.sandbox.kind === "compared").map(
        (row) => (row.sandbox.kind === "compared" ? row.sandbox.commit : ""),
      ),
    );
    expect(cited.size).toBeGreaterThan(0);
    for (const commit of cited) {
      expect(
        citable(commit),
        `${commit} is not reachable from origin/main or an evidence/* tag, ` +
          "so a clone of main does not have it. A commit on this pull " +
          "request's own branch is dropped by the squash merge: tag it " +
          `evidence/${commit} (see "Citing a run's commit" in ` +
          "CONTRIBUTING.md). If that tag is already on GitHub, run " +
          "`git fetch --tags origin`; if origin/main is stale, " +
          "`git fetch origin +refs/heads/main:refs/remotes/origin/main` " +
          "(in a clone of your fork, sync the fork's main first)",
      ).toBe(true);
    }
  });

  it("refuses a commit only an unreachable object, its own branch or another tag holds (#1447)", () => {
    // The rule above, against a scratch repository whose commits sit exactly
    // where the rule draws its lines, with the scratch `main` as the base.
    // The deleted branch's commit is the #1447 case: its object is still
    // there, which the old existence check accepted, and no clone would
    // download it. The checked-out branch's commit is the case a HEAD rule
    // cannot state: HEAD reaches it, and the squash merge would drop it.
    const dir = mkdtempSync(join(tmpdir(), "paypal-emulator-citable-"));
    const env = gitSandboxEnv();
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
    const commitOn = (branch: string, from = "main") => {
      git("checkout", "--quiet", "-b", branch, from);
      git("commit", "--quiet", "--allow-empty", "-m", branch);
      const sha = git("rev-parse", "--short", "HEAD");
      git("checkout", "--quiet", "main");
      return sha;
    };
    try {
      initSandboxRepo(dir, env);
      git("commit", "--quiet", "--allow-empty", "-m", "main");
      const onMain = git("rev-parse", "--short", "HEAD");

      const squashed = commitOn("squashed");
      git("branch", "--quiet", "-D", "squashed");
      const evidence = commitOn("run");
      git("tag", "-a", `evidence/${evidence}`, evidence, "-m", "evidence");
      git("branch", "--quiet", "-D", "run");
      const otherTag = commitOn("other");
      git("tag", `other/${otherTag}`, otherTag);
      git("branch", "--quiet", "-D", "other");
      // A commit on top of the tagged one: the tag does not reach it.
      const pastTheTag = commitOn("past-the-tag", evidence);
      git("branch", "--quiet", "-D", "past-the-tag");
      // A nested tag name, which the ruleset's `evidence/*` does not protect.
      const nested = commitOn("nested");
      git("tag", "-a", `evidence/2026/${nested}`, nested, "-m", "nested");
      git("branch", "--quiet", "-D", "nested");
      // main moves on, so no tag reaches its tip.
      git("commit", "--quiet", "--allow-empty", "-m", "main again");
      const laterOnMain = git("rev-parse", "--short", "HEAD");
      // A pull request's own commit, checked out and not deleted.
      git("checkout", "--quiet", "-b", "pull-request");
      git("commit", "--quiet", "--allow-empty", "-m", "pull request");
      const ownBranch = git("rev-parse", "--short", "HEAD");
      // The base the rule asks, written out: CITATION_BASE in its place would
      // let a seeded `CITATION_BASE = "HEAD"` move the checked-out branch here
      // and fail for the wrong reason.
      git("update-ref", "refs/remotes/origin/main", "main");

      const at = { cwd: dir, env };
      expect(citable(onMain, at), "a commit on main's history").toBe(true);
      expect(citable(laterOnMain, at), "main's tip, which no tag reaches").toBe(
        true,
      );
      expect(
        citable(evidence, at),
        "a commit only an evidence/ tag reaches",
      ).toBe(true);
      // The precondition that makes the next line the #1447 case.
      expect(
        spawnSync("git", ["cat-file", "-e", `${squashed}^{commit}`], at).status,
        "the deleted branch's commit object is still present",
      ).toBe(0);
      expect(
        citable(squashed, at),
        "a commit only an unreachable object holds",
      ).toBe(false);
      expect(
        citable(otherTag, at),
        "a commit only a tag outside evidence/ reaches",
      ).toBe(false);
      expect(
        citable(pastTheTag, at),
        "a commit on top of an evidence/ tag",
      ).toBe(false);
      expect(
        citable(nested, at),
        "a commit only a nested evidence/a/b tag reaches",
      ).toBe(false);
      // The precondition that makes the next line the review of #1472's case.
      expect(
        spawnSync(
          "git",
          ["merge-base", "--is-ancestor", `${ownBranch}^{commit}`, "HEAD"],
          at,
        ).status,
        "HEAD reaches the pull request's own commit",
      ).toBe(0);
      expect(
        citable(ownBranch, at),
        "a commit only the checked-out branch holds",
      ).toBe(false);
      expect(citable("0000000", at), "a commit that does not exist").toBe(
        false,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("answers item 7 of issue #283 with rows rather than an absence", () => {
    // The money path. Since #624 a card create captures at sandbox, so the
    // capture, its refund and the tracker routes carry a comparison; since
    // #691 a card create authorizes there and here alike, so the
    // authorization's capture, void and read carry one too, and so does the
    // order's authorize route, through the refusal sandbox answers a card
    // order that already authorized.
    const moneyPath = [
      ["POST", ["v2", "checkout", "orders", "ORDER-1", "authorize"]],
      ["POST", ["v2", "payments", "authorizations", "AUTH-1", "capture"]],
      ["POST", ["v2", "payments", "authorizations", "AUTH-1", "void"]],
      ["GET", ["v2", "payments", "authorizations", "AUTH-1"]],
      ["POST", ["v2", "checkout", "orders", "ORDER-1", "capture"]],
      ["POST", ["v2", "payments", "captures", "CAP-1", "refund"]],
    ] as const;
    for (const [method, segments] of moneyPath) {
      const row = matrixRowFor(method, segments);
      expect(row, `${method} /${segments.join("/")}`).not.toBeNull();
      if (row === null) continue;
      expect(row.sandbox.kind, row.operation).toBe("compared");
      expect(matrixCells(row).at(-1), row.operation).not.toContain(
        NOT_VERIFIED,
      );
    }
  });
});

describe("how every cell reads", () => {
  /** Every cell of every row, with the row and column it came from. */
  const CELLS: Array<{ row: MatrixRow; column: string; text: string }> =
    COMPATIBILITY_MATRIX.flatMap((row) =>
      matrixCells(row).map((text, index) => ({
        row,
        column: MATRIX_COLUMNS[index] ?? `column ${index}`,
        text,
      })),
    );

  it("prints words in every cell of every row", () => {
    expect(CELLS).toHaveLength(
      COMPATIBILITY_MATRIX.length * MATRIX_COLUMNS.length,
    );
    for (const { row, column, text } of CELLS) {
      const where = `${row.operation} — ${column}`;
      expect(text.trim(), where).not.toBe("");
      // A dash is never a value: an empty field says the word instead.
      expect(text.trim(), where).not.toBe("-");
      expect(text, where).not.toMatch(/[—–]/);
    }
  });

  it("leaves no backtick to print as text and no empty code span (#725)", () => {
    // The evidence prose marks code with Markdown backticks and the page draws
    // each pair as `<code>`. A backtick with no partner stays in the prose,
    // where a reader would see it, and an empty pair draws an empty `<code>`
    // where a word was dropped, so this names the cell that carries either.
    for (const { row, column, text } of CELLS) {
      const where = `${row.operation} — ${column}`;
      const spans = cellSpans(text);
      expect(spans.map((span) => span.text).join(""), where).not.toContain("`");
      expect(
        spans.filter((span) => span.kind === "code" && span.text === ""),
        where,
      ).toEqual([]);
    }
  });

  it("opens a cell with `not verified` exactly where the evidence is missing", () => {
    const unverified = CELLS.filter(({ text }) =>
      text.startsWith(NOT_VERIFIED),
    );
    // The interesting boundary: the rows with no evidence are the reason the
    // page exists, so a matrix that stopped admitting them would be the bug.
    expect(unverified.length).toBeGreaterThan(0);
    // The VALUE position is what carries the meaning. A compared row opens
    // with its commit, and may still say inside the sentence which part of
    // the operation the run did not reach, which is what the orders capture
    // does; an unverified row opens with the words and nothing else can.
    for (const row of COMPATIBILITY_MATRIX) {
      const cell = matrixCells(row).at(-1) ?? "";
      const opening =
        row.sandbox.kind === "compared"
          ? `${row.sandbox.commit} on ${row.sandbox.date}: `
          : NOT_VERIFIED;
      expect(cell.startsWith(opening), `${row.operation}: ${cell}`).toBe(true);
    }
  });

  it("answers every column for the first row, in the order the page prints", () => {
    const create = matrixRowFor("POST", ["v2", "checkout", "orders"]);
    expect(create).not.toBeNull();
    if (create === null) return;
    const cells = matrixCells(create);
    expect(cells[0]).toBe("POST /v2/checkout/orders");
    expect(cells[1]).toBe("yes");
    expect(cells[2]).toBe("vendored OpenAPI");
    expect(cells[4]).toBe("Orders v2. Recorded drift on keyPaths");
  });

  it("reads `none` where the guard proved no scenario reaches the operation", () => {
    // `not verified` is for what nobody established. An empty coverage cell
    // was established: the scenario sweep above fails if any step reaches an
    // operation this row does not credit, so "none" is a measurement.
    const uncovered = COMPATIBILITY_MATRIX.filter(
      (row) => row.scenarios.length === 0,
    );
    expect(uncovered.length).toBeGreaterThan(0);
    for (const row of uncovered) {
      expect(matrixCells(row)[4], row.operation).toBe("none");
    }
    for (const row of COMPATIBILITY_MATRIX) {
      if (row.scenarios.length === 0) continue;
      expect(matrixCells(row)[4], row.operation).not.toBe("none");
    }
  });
});

describe("how a cell splits into prose and code", () => {
  it.each([
    [
      "no backtick: one prose span",
      "204 No Content",
      [["prose", "204 No Content"]],
    ],
    [
      "a pair inside prose",
      "a `replace` of it",
      [
        ["prose", "a "],
        ["code", "replace"],
        ["prose", " of it"],
      ],
    ],
    [
      "code at both ends: no empty prose span",
      "`/op` to `/0/op`",
      [
        ["code", "/op"],
        ["prose", " to "],
        ["code", "/0/op"],
      ],
    ],
    [
      "an unpaired backtick stays in the prose, for the guard to catch",
      "`from` then ` alone",
      [
        ["code", "from"],
        ["prose", " then ` alone"],
      ],
    ],
    [
      "an empty pair stays as an empty code span, for the guard to catch",
      "a `` b",
      [
        ["prose", "a "],
        ["code", ""],
        ["prose", " b"],
      ],
    ],
    ["one lone backtick", "`", [["prose", "`"]]],
    ["the empty string", "", []],
  ])("%s", (_, cell, spans) => {
    expect(cellSpans(cell).map(({ kind, text }) => [kind, text])).toEqual(
      spans,
    );
  });
});
