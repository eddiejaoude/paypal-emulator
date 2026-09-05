/**
 * Which runs are allowed to write `coverage/unit` — and which runs the 90%
 * unit floor therefore rides on.
 *
 * `coverage:merge` trusts whatever is sitting in `coverage/unit`, so a scoped
 * `npx vitest run <file>` that rewrote that directory with a two-file subset
 * made a hand-run gate compute a percentage from the wrong population and
 * print it as a plausible number (#231). Coverage is now opt-in through
 * COVERAGE=1, which moves two properties into places a test can hold:
 *
 *   • the provider is enabled by the ENVIRONMENT, so a scoped run writes
 *     nothing;
 *   • the floor lives in the provider's `onEnd`, so it only runs when coverage
 *     does — which means the floor now depends on the `test:unit` npm script
 *     setting the variable, and on every caller going through that script
 *     rather than calling vitest itself.
 *
 * The second one is the one that rots silently: a hook, or ci.yml's
 * `coverage-unit` step, calling `npx vitest run` would keep passing while
 * enforcing nothing and uploading a report with no floor behind it. It is
 * asserted here from both sides — the real files, and synthetic scripts that
 * must be flagged, so the detector is watched failing rather than trusted
 * (CONTRIBUTING.md → "Negative tests for every gate").
 *
 * Decisions and paths only. Nothing here asserts a printf string.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

/** The coverage options the config resolves to for a given COVERAGE value. */
async function coverageEnabledWith(value: string | undefined) {
  vi.stubEnv("COVERAGE", value);
  // Dynamic import, and the one case the static rule exempts: `enabled` is
  // decided at module scope from the environment, so observing both answers
  // means re-evaluating the config after each stub. A static import is
  // evaluated once, before any stub can be in place.
  vi.resetModules();
  const { default: config } = await import("@/vitest.config");
  const coverage = config.test?.coverage;
  // A config that stopped declaring coverage options would make every
  // assertion below vacuously true.
  if (!coverage) throw new Error("the default config declares no coverage");
  return coverage;
}

/**
 * The lines of a hook script — or of a workflow, whose comments start the same
 * way — that invoke vitest directly, comments and blanks dropped. A caller
 * that wants coverage must have none: `npm run test:unit` is what carries
 * COVERAGE=1, and a direct call silently loses the floor.
 */
function directVitestCalls(script: string): string[] {
  return script
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .filter((line) => /(^|[\s;&|(])(npx\s+)?vitest\b/.test(line));
}

// The real manifest, so a renamed or rewritten script is what this measures.
const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
  scripts: Record<string, string>;
};
const scripts = manifest.scripts;

// The config's own once-per-realm latch for the "no floor ran" notice. Cast
// because globalThis carries no declaration for it — nothing is validated
// here, the property is this repo's and the config sets it two files away.
const realm = globalThis as { __studioUnitFloorArmed?: boolean };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("unit coverage", () => {
  it("is written only when COVERAGE is exactly 1", async () => {
    // The whole input matrix, not just the case that motivated the change:
    // anything but the literal "1" must leave coverage/unit alone.
    for (const value of [
      undefined,
      "",
      "   ",
      "0",
      "01",
      " 1",
      "true",
      "TRUE",
      "yes",
    ]) {
      const coverage = await coverageEnabledWith(value);
      expect(coverage.enabled, `COVERAGE=${JSON.stringify(value)}`).toBe(false);
    }
    expect((await coverageEnabledWith("1")).enabled).toBe(true);
  });

  it("still reports into coverage/unit when it is enabled", async () => {
    // The path coverage:merge reads (coverage/unit/raw). A provider enabled
    // into a different directory would leave the merge reading a stale half.
    expect((await coverageEnabledWith("1")).reportsDirectory).toBe(
      "coverage/unit",
    );
  });

  it("registers no exit handler when a test imports the config", async () => {
    // The "no floor ran" notice is armed at module scope, and a worker
    // generates no report — so arming it here would print that notice during
    // a perfectly healthy full run. Both this file and
    // contract-suite-isolation.test.ts import the config, so it would.
    //
    // The latch is cleared first because an import above already tripped it:
    // what has to be measured is the arming DECISION, not the latch. Seeded
    // by removing the worker guard, which turns this red.
    delete realm.__studioUnitFloorArmed;
    try {
      const before = process.listenerCount("exit");
      await coverageEnabledWith(undefined);
      expect(process.listenerCount("exit")).toBe(before);
    } finally {
      // Latched again so no later import in this worker can arm one either.
      realm.__studioUnitFloorArmed = true;
    }
  });
});

describe("the test:unit script", () => {
  it("sets COVERAGE=1 ahead of vitest, as the e2e half does", () => {
    expect(scripts["test:unit"]).toMatch(/^COVERAGE=1\s+vitest\b/);
    expect(scripts["test:e2e:coverage"]).toMatch(/^COVERAGE=1\s/);
  });

  it("is a single command, so npm's appended flags land on vitest", () => {
    // `.husky/pre-push` runs `npm run test:unit -- --allowOnly=false`, which
    // npm appends to the END of the script. A second command (`&&`, `;`) would
    // take the flag instead — the reason the hook gives playwright's
    // --forbid-only a step of its own rather than appending to
    // test:e2e:coverage, which ends in `&& node scripts/coverage-e2e.mjs`.
    expect(scripts["test:unit"]).not.toMatch(/&&|;|\|\|/);
  });
});

describe("the places that invoke the unit suite for its coverage", () => {
  // Read-only: these files belong to #170/#232 and to CI. What matters here is
  // that each reaches vitest through the script that turns coverage on, since
  // that is now where the provider — and so the floor — is switched on.
  //
  // ci.yml is in the list because its `coverage-unit` artefact is what the
  // merge job downloads: a run that stopped producing coverage there would
  // fail the merged gate from the other side of the workflow.
  it.each([".husky/pre-commit", ".husky/pre-push", ".github/workflows/ci.yml"])(
    "%s runs the unit suite through npm run test:unit",
    (file) => {
      const script = readFileSync(file, "utf8");
      expect(script).toMatch(/npm run test:unit\b/);
      expect(directVitestCalls(script)).toEqual([]);
    },
  );

  it("flags a hook that calls vitest itself", () => {
    // The negative half: without this, the assertion above passes for a
    // detector that has stopped detecting.
    expect(directVitestCalls("npx vitest run tests/unit/a.test.ts")).toEqual([
      "npx vitest run tests/unit/a.test.ts",
    ]);
    expect(directVitestCalls("run vitest run --allowOnly=false")).toHaveLength(
      1,
    );
    expect(directVitestCalls("if ! vitest run; then exit 1; fi")).toHaveLength(
      1,
    );
    // Prose about vitest in a comment is not an invocation, and the script
    // this repo's hooks actually use is not one either.
    expect(
      directVitestCalls("# vitest's allowOnly defaults to ON locally"),
    ).toEqual([]);
    expect(directVitestCalls("npm run test:unit -- --allowOnly=false")).toEqual(
      [],
    );
  });
});
