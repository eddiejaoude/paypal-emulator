/**
 * Tests for `npm run workflows:run` (scripts/workflows-run.mjs, #352).
 *
 * What is held here is the half of the command that needs no server: which
 * invocations it refuses, the isolated data directory it builds (one per
 * run, sharing no file with the developer's directory or another run), the
 * environment its PayPal Emulator starts with, and the results it writes and the exit
 * code it returns. The route it calls is held by
 * workflow-run-route.test.ts; a run end to end is the smoke run in the pull
 * request, because it needs a production build.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildReport,
  entryFor,
  exitCodeFor,
  findProfile,
  liveIntentProblem,
  main,
  parseArgs,
  progressLines,
  readSources,
  renderJunit,
  RESULTS_FORMAT,
  seedDataDir,
} from "../../scripts/workflows-run.mjs";
// The boot half, shared with the test helper's start() (#1201).
import { freePort, paypalEmulatorEnv } from "../../packages/test/server.mjs";
import { tempDataDir } from "../support/temp-data-dir";

/** The data directory this file's children are given (tests/setup.ts). */
const childDataDir = tempDataDir("workflows-run-script");

const dirs: string[] = [];

function scratch(): string {
  const dir = mkdtempSync(
    join(tmpdir(), "paypal-emulator-workflows-run-test-"),
  );
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const DEFINITION = JSON.stringify({
  format: "paypal-emulator-workflow",
  version: 1,
  name: "Read products",
  steps: [],
});

/** A finished run as the route answers it. */
function result(status: "passed" | "failed") {
  return {
    workflowId: "wf-0000000000a1",
    name: "Read & check <products>",
    runId: "wr-0000000000b1",
    target: "emulator",
    status,
    startedAt: "2026-10-22T06:00:00.000Z",
    durationMs: 1234,
    parity: "1 of 2 request steps have no recorded sandbox comparison.",
    steps: [
      {
        number: 1,
        name: "List products",
        kind: "request",
        status: "passed",
        httpStatus: 200,
        durationMs: 12,
        logId: "req-1-a",
        assertions: [
          {
            label: "HTTP status",
            passed: true,
            expected: "200",
            observed: "200",
          },
        ],
      },
      {
        number: 2,
        name: "Read one",
        kind: "request",
        status: status === "passed" ? "passed" : "failed",
        httpStatus: status === "passed" ? 200 : 404,
        durationMs: 8,
        requestId: "key-1",
        logId: "req-2-b",
        assertions: [
          {
            label: "HTTP status",
            passed: status === "passed",
            expected: "200",
            observed: status === "passed" ? "200" : "404",
          },
        ],
      },
      ...(status === "failed"
        ? [
            {
              number: 3,
              name: "Never sent",
              kind: "request",
              status: "not-run",
              assertions: [],
            },
          ]
        : []),
    ],
    ...(status === "failed"
      ? {
          firstFailure: {
            index: 1,
            stepName: "Read one",
            check: "HTTP status",
            expected: "200",
            observed: "404",
          },
        }
      : {}),
  };
}

const NAMED = { source: "flows/read.json", workflowId: "wf-0000000000a1" };

describe("arguments", () => {
  it("takes workflows and every option", () => {
    expect(
      parseArgs([
        "wf-0123456789ab",
        "flows/read.json",
        "--cassettes",
        "fixtures/cassettes",
        "--data-dir",
        "/tmp/paypal-emulator",
        "--format",
        "junit",
        "--output",
        "results.xml",
        "--keep-data-dir",
      ]),
    ).toEqual({
      ok: true,
      help: false,
      options: {
        workflows: ["wf-0123456789ab", "flows/read.json"],
        sandbox: false,
        profile: null,
        cassettes: "fixtures/cassettes",
        dataDir: "/tmp/paypal-emulator",
        format: "junit",
        output: "results.xml",
        keepDataDir: true,
      },
    });
  });

  it("takes a sandbox run only with a named profile", () => {
    expect(
      parseArgs(["--sandbox", "--profile", "Checkout app", "a.json"]),
    ).toMatchObject({
      ok: true,
      options: { sandbox: true, profile: "Checkout app", format: "json" },
    });
  });

  it("answers help before judging anything else", () => {
    expect(parseArgs(["--bogus", "--help"])).toEqual({
      ok: false,
      error: "--bogus is not an option this command takes.",
    });
    expect(parseArgs(["--help", "--bogus"])).toEqual({ ok: true, help: true });
  });

  it.each([
    ["no workflow at all", [], /Name at least one workflow/],
    [
      "--sandbox with no profile",
      ["--sandbox", "a.json"],
      /--sandbox needs --profile/,
    ],
    [
      "a profile with no --sandbox",
      ["--profile", "x", "a.json"],
      /--profile only applies/,
    ],
    [
      "cassettes against the sandbox",
      ["--sandbox", "--profile", "x", "--cassettes", "c", "a.json"],
      /cannot be combined with --sandbox/,
    ],
    ["an unknown option", ["--live", "a.json"], /--live is not an option/],
    [
      "a value-taking option at the end",
      ["a.json", "--output"],
      /--output needs a value/,
    ],
    [
      "an option where a value belongs",
      ["--profile", "--sandbox"],
      /--profile needs a value/,
    ],
    [
      "a blank value",
      ["--data-dir", "  ", "a.json"],
      /--data-dir needs a value/,
    ],
    [
      "a format it does not write",
      ["--format", "xml", "a.json"],
      /json or junit/,
    ],
  ])("refuses %s", (_, argv, error) => {
    const parsed = parseArgs(argv);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.error).toMatch(error);
  });
});

describe("live PayPal", () => {
  it.each([
    [
      "PAYPAL_EMULATOR_ALLOW_LIVE set to anything, empty included",
      { PAYPAL_EMULATOR_ALLOW_LIVE: "" },
    ],
    [
      "PAYPAL_ENVIRONMENT live, in any case and spacing",
      { PAYPAL_ENVIRONMENT: " LIVE " },
    ],
  ])("refuses to start with %s", (_, env) => {
    expect(liveIntentProblem(env)).toMatch(/PayPal Emulator has no live mode/);
  });

  it("starts with sandbox or no environment named", () => {
    expect(liveIntentProblem({ PAYPAL_ENVIRONMENT: "sandbox" })).toBeNull();
    expect(liveIntentProblem({})).toBeNull();
  });

  it("exits 2 before reading any workflow when live intent is declared", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.stubEnv("PAYPAL_EMULATOR_ALLOW_LIVE", "1");
    try {
      expect(await main(["missing.json"])).toBe(2);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(String(stderr.mock.calls[0]?.[0])).toMatch(
      /PAYPAL_EMULATOR_ALLOW_LIVE is set/,
    );
  });

  it("exits 2 with the usage for arguments it refuses, and 0 for help", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    expect(await main([])).toBe(2);
    expect(String(stderr.mock.calls[0]?.[0])).toMatch(
      /^Name at least one workflow/,
    );
    expect(await main(["--help"])).toBe(0);
    expect(String(stderr.mock.calls[1]?.[0])).toMatch(
      /^Usage: npm run workflows:run/,
    );
  });
});

describe("reading workflows and sandbox apps", () => {
  it("reads a saved id from the data directory and a path from the working directory", () => {
    const dataDir = scratch();
    const cwd = scratch();
    mkdirSync(join(dataDir, "workflows"));
    writeFileSync(join(dataDir, "workflows", "wf-0123456789ab.json"), "saved");
    writeFileSync(join(cwd, "mine.json"), "file");
    expect(readSources(["wf-0123456789ab", "mine.json"], dataDir, cwd)).toEqual(
      {
        ok: true,
        sources: [
          { source: "wf-0123456789ab", text: "saved" },
          { source: "mine.json", text: "file" },
        ],
      },
    );
  });

  it("names the directory for a saved id it cannot find, and the path for a file", () => {
    const dataDir = scratch();
    expect(readSources(["wf-0123456789ab"], dataDir, dataDir)).toEqual({
      ok: false,
      error: `wf-0123456789ab is not a saved workflow in ${dataDir} (ENOENT).`,
    });
    expect(readSources(["nope.json"], dataDir, dataDir)).toEqual({
      ok: false,
      error: `Could not read the definition file ${join(dataDir, "nope.json")} (ENOENT).`,
    });
  });

  const state = (profiles: unknown[]) =>
    JSON.stringify({
      dataSource: "real",
      config: { credential_profiles: JSON.stringify(profiles) },
    });
  const app = (id: string, label: string) => ({
    id,
    label,
    clientId: "paypal-emulator-mock",
    secret: "paypal-emulator-mock",
  });

  it("finds a sandbox app by id, then by label", () => {
    const stored = state([app("p1", "Shop"), app("p2", "p1")]);
    expect(findProfile(stored, "p1")).toMatchObject({
      ok: true,
      profile: { id: "p1" },
    });
    expect(findProfile(stored, "Shop")).toMatchObject({
      ok: true,
      profile: { id: "p1" },
    });
  });

  it.each([
    [
      "a label two apps share",
      state([app("p1", "Shop"), app("p2", "Shop")]),
      "Shop",
      /2 sandbox apps are labeled Shop.*p1, p2/,
    ],
    [
      "a name nothing has",
      state([app("p1", "Shop")]),
      "Other",
      /No stored sandbox app has the id or label Other\. Stored: Shop/,
    ],
    ["no stored apps", state([]), "Shop", /No sandbox app is stored/],
    ["settings that are not JSON", "{", "Shop", /could not be read/],
    [
      "profiles that are not a list",
      JSON.stringify({ config: { credential_profiles: "{}" } }),
      "Shop",
      /No sandbox app is stored/,
    ],
  ])("refuses %s", (_, text, name, error) => {
    const found = findProfile(text, name);
    expect(found.ok).toBe(false);
    expect(found.ok ? "" : found.error).toMatch(error);
  });
});

describe("the isolated data directory", () => {
  it("holds the workflows under fresh ids and an emulator PayPal Emulator's settings", () => {
    const dir = scratch();
    const named = seedDataDir(dir, {
      sources: [
        { source: "a.json", text: DEFINITION },
        { source: "a.json", text: DEFINITION },
      ],
      profile: null,
      cassettes: null,
    });
    expect(named).toHaveLength(2);
    expect(named[0]?.workflowId).toMatch(/^wf-[0-9a-f]{12}$/);
    // The same file named twice runs twice, as two workflows.
    expect(named[0]?.workflowId).not.toBe(named[1]?.workflowId);
    for (const { workflowId } of named) {
      expect(
        readFileSync(join(dir, "workflows", `${workflowId}.json`), "utf8"),
      ).toBe(DEFINITION);
    }
    expect(JSON.parse(readFileSync(join(dir, "state.json"), "utf8"))).toEqual({
      dataSource: null,
      config: {},
    });
    expect(statSync(join(dir, "state.json")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, "cassettes"))).toBe(false);
  });

  it("turns strict replay on and copies only the regular cassette files", () => {
    const source = scratch();
    writeFileSync(join(source, "session-1.json"), "[]");
    writeFileSync(join(source, "notes.txt"), "not a cassette");
    writeFileSync(join(source, "bad name.json"), "[]");
    const outside = join(scratch(), "outside.json");
    writeFileSync(outside, "[]");
    symlinkSync(outside, join(source, "linked.json"));
    const dir = scratch();
    seedDataDir(dir, { sources: [], profile: null, cassettes: source });
    expect(readdirSync(join(dir, "cassettes"))).toEqual(["session-1.json"]);
    expect(
      JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).config,
    ).toEqual({
      cassette_mode: "replay",
      cassette_strict: "true",
    });
  });

  it("gives two runs copies, so neither can change the other's cassettes or the source", () => {
    const source = scratch();
    writeFileSync(join(source, "s.json"), "original");
    const first = scratch();
    const second = scratch();
    const a = seedDataDir(first, {
      sources: [{ source: "x", text: DEFINITION }],
      profile: null,
      cassettes: source,
    });
    const b = seedDataDir(second, {
      sources: [{ source: "x", text: DEFINITION }],
      profile: null,
      cassettes: source,
    });
    writeFileSync(join(first, "cassettes", "s.json"), "changed by run one");
    expect(readFileSync(join(second, "cassettes", "s.json"), "utf8")).toBe(
      "original",
    );
    expect(readFileSync(join(source, "s.json"), "utf8")).toBe("original");
    expect(a[0]?.workflowId).not.toBe(b[0]?.workflowId);
  });

  it("stores the one named sandbox app as the active profile", () => {
    const dir = scratch();
    const profile = {
      id: "p2",
      label: "Shop",
      clientId: "paypal-emulator-mock",
      secret: "paypal-emulator-mock",
    };
    seedDataDir(dir, { sources: [], profile, cassettes: null });
    const stored = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    expect(stored).toEqual({
      dataSource: "real",
      config: {
        credential_profiles: JSON.stringify([profile]),
        active_credential_profile: "p2",
      },
    });
  });
});

describe("the isolated PayPal Emulator", () => {
  it("points every file and its emulator at the run's own directory and port", () => {
    const env = paypalEmulatorEnv(
      {
        PAYPAL_ENVIRONMENT: "sandbox",
        PAYPAL_EMULATOR_DATA_DIR: ".paypal-emulator",
        PATH: "/bin",
      },
      { port: 54321, dataDir: "/tmp/run", sandbox: false },
    );
    expect(env).toEqual({
      PATH: "/bin",
      PAYPAL_ENVIRONMENT: "",
      PAYPAL_EMULATOR_OFFLINE: "1",
      PAYPAL_EMULATOR_DATA_DIR: "/tmp/run",
      PAYPAL_EMULATOR_CATALOG_FILE: join("/tmp/run", "paypal.catalog.ts"),
      PAYPAL_EMULATOR_CATALOG_LOCKFILE: join(
        "/tmp/run",
        "paypal.catalog.lock.json",
      ),
      PAYPAL_EMULATOR_MOCK_URL: "http://127.0.0.1:54321/api/mock",
    });
  });

  it("unpins offline for a sandbox run, overriding a pin in .env.local", () => {
    expect(
      paypalEmulatorEnv(
        { PAYPAL_EMULATOR_OFFLINE: "1" },
        { port: 1, dataDir: "/d", sandbox: true },
      ).PAYPAL_EMULATOR_OFFLINE,
    ).toBe("");
  });

  it("picks a loopback port that is free to listen on", async () => {
    const port = await freePort();
    expect(port).toBeGreaterThan(0);
    const server = createServer();
    server.listen(port, "127.0.0.1");
    // Rejects on `error`, which is what a port in use raises.
    await once(server, "listening");
    server.close();
    await once(server, "close");
  });
});

describe("results", () => {
  it("reads a finished run as passed or failed, and anything else as not run", () => {
    expect(entryFor(NAMED, 200, result("passed"))).toMatchObject({
      status: "passed",
    });
    expect(entryFor(NAMED, 200, result("failed"))).toMatchObject({
      status: "failed",
    });
    expect(
      entryFor(NAMED, 422, {
        name: "PAYPAL_EMULATOR_WORKFLOW_NOT_HEADLESS",
        message: "needs a buyer",
      }),
    ).toEqual({ ...NAMED, status: "unsupported", message: "needs a buyer" });
    expect(entryFor(NAMED, 422, { name: "OTHER", message: "m" })).toMatchObject(
      { status: "error" },
    );
    expect(entryFor(NAMED, 404, { message: "gone" })).toMatchObject({
      status: "error",
      message: "gone",
    });
    expect(entryFor(NAMED, 500, null)).toMatchObject({
      status: "error",
      message: "PayPal Emulator answered HTTP 500.",
    });
    // A 200 that is not a result is not a pass.
    expect(entryFor(NAMED, 200, {})).toMatchObject({ status: "error" });
  });

  it("bounds a message at 500 characters", () => {
    expect(entryFor(NAMED, 409, { message: "m".repeat(501) })).toMatchObject({
      message: `${"m".repeat(500)}… [truncated]`,
    });
    expect(entryFor(NAMED, 409, { message: "m".repeat(500) })).toMatchObject({
      message: "m".repeat(500),
    });
  });

  it("counts every outcome and exits 0 only when every workflow passed", () => {
    const passed = entryFor(NAMED, 200, result("passed"));
    const unsupported = entryFor(NAMED, 422, {
      name: "PAYPAL_EMULATOR_WORKFLOW_NOT_HEADLESS",
      message: "m",
    });
    const entries = [
      passed,
      entryFor(NAMED, 200, result("failed")),
      unsupported,
      entryFor(NAMED, 404, { message: "m" }),
    ];
    const report = buildReport({
      mode: "emulator",
      startedAt: "t",
      durationMs: 5,
      entries,
    });
    expect(report).toMatchObject({
      format: RESULTS_FORMAT,
      version: 1,
      mode: "emulator",
      summary: { total: 4, passed: 1, failed: 1, unsupported: 1, errors: 1 },
    });
    expect(exitCodeFor(report)).toBe(1);
    const allPassed = buildReport({
      mode: "emulator",
      startedAt: "t",
      durationMs: 5,
      entries: [passed],
    });
    expect(exitCodeFor(allPassed)).toBe(0);
    const oneUnsupported = buildReport({
      mode: "emulator",
      startedAt: "t",
      durationMs: 5,
      entries: [unsupported],
    });
    expect(exitCodeFor(oneUnsupported)).toBe(1);
  });

  it("writes JUnit with one suite per workflow, one case per step, escaped", () => {
    const report = buildReport({
      mode: "emulator",
      startedAt: "2026-10-22T06:00:00.000Z",
      durationMs: 2000,
      entries: [
        entryFor(NAMED, 200, result("passed")),
        entryFor(NAMED, 200, result("failed")),
        entryFor({ source: 'needs "buyer".json', workflowId: "wf-1" }, 422, {
          name: "PAYPAL_EMULATOR_WORKFLOW_NOT_HEADLESS",
          message: "Step 2 waits for a buyer\u0007",
        }),
      ],
    });
    const xml = renderJunit(report);
    expect(xml).toMatch(
      /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<testsuites name="PayPal Emulator workflows" tests="6" failures="1" errors="1" time="2\.000"/,
    );
    expect(xml).toContain(
      '<testsuite name="Read &amp; check &lt;products&gt;" tests="3" failures="1" errors="0" skipped="1" time="1.234"',
    );
    expect(xml).toContain(
      '<failure type="HTTP status" message="HTTP status: expected 200, observed 404">',
    );
    expect(xml).toContain(
      '<skipped message="Not run: an earlier step failed."/>',
    );
    expect(xml).toContain(
      "<system-out>PayPal-Request-Id key-1, log req-2-b</system-out>",
    );
    expect(xml).toContain(
      '<testsuite name="needs &quot;buyer&quot;.json" tests="1" failures="0" errors="1"',
    );
    // A control character XML cannot carry is dropped rather than written.
    expect(xml).toContain(
      '<error type="unsupported" message="Step 2 waits for a buyer"/>',
    );
    expect(xml).not.toContain("\u0007");
  });

  const STOPPED =
    "PayPal Emulator stopped (it was restarted or closed) while this step was running.";

  /**
   * A run PayPal Emulator stopped mid-step, as `headlessResult` reports it: the step
   * in flight failed with no assertion, carrying the check and observation
   * (held in tests/unit/workflow-runner.test.ts).
   */
  function stoppedRun(stepInFlight: "marked" | "not marked") {
    const run = result("failed");
    return {
      ...run,
      steps: run.steps.map((step) =>
        step.number === 2
          ? {
              number: 2,
              name: "Read one",
              kind: "request",
              status: stepInFlight === "marked" ? "failed" : "not-run",
              assertions: [],
              ...(stepInFlight === "marked"
                ? { error: `PayPal Emulator: ${STOPPED}` }
                : {}),
            }
          : step,
      ),
      firstFailure: {
        index: 1,
        stepName: "Read one",
        check: "PayPal Emulator",
        observed: STOPPED,
      },
    };
  }

  it("writes a stopped run's step as a JUnit failure and a progress failure", () => {
    const entry = entryFor(NAMED, 200, stoppedRun("marked"));
    expect(entry.status).toBe("failed");
    const xml = renderJunit(
      buildReport({
        mode: "emulator",
        startedAt: "t",
        durationMs: 1,
        entries: [entry],
      }),
    );
    expect(xml).toContain(
      '<testsuites name="PayPal Emulator workflows" tests="3" failures="1" errors="0"',
    );
    expect(xml).toContain('tests="3" failures="1" errors="0" skipped="1"');
    expect(xml).toContain(
      `<failure type="PayPal Emulator" message="PayPal Emulator: ${STOPPED}">`,
    );
    expect(progressLines(entry)[1]).toBe(
      `  ✗ 2. Read one\n      PayPal Emulator: ${STOPPED}`,
    );
  });

  it("reads a failed run that names no failed step as could not run, never as a pass-shaped result", () => {
    // headlessResult marks the step a stopped run failed on, so the route
    // only answers this shape when firstFailure is past the last step; the
    // command judges the shape, whatever the index says.
    expect(entryFor(NAMED, 200, stoppedRun("not marked"))).toMatchObject({
      status: "error",
      message: expect.stringMatching(
        /^The run failed after its last step: \{"index":1/,
      ),
    });
    const run = result("failed");
    expect(entryFor(NAMED, 200, run)).toEqual({
      ...NAMED,
      status: "failed",
      result: run,
    });
  });

  it("prints a failed step with what was expected, what came back, and its ids", () => {
    expect(progressLines(entryFor(NAMED, 200, result("failed")))).toEqual([
      "  ✓ 1. List products  200  12 ms",
      "  ✗ 2. Read one  404  8 ms\n      HTTP status: expected 200, observed 404\n      PayPal-Request-Id key-1, log req-2-b",
      "  · 3. Never sent  (not run)",
      "  Failed at step 2 (Read one): HTTP status.",
      "  1 of 2 request steps have no recorded sandbox comparison.",
    ]);
    expect(progressLines(entryFor(NAMED, 200, result("passed"))).at(-2)).toBe(
      "  Passed in 1.234 s.",
    );
    expect(
      progressLines(
        entryFor(NAMED, 422, {
          name: "PAYPAL_EMULATOR_WORKFLOW_NOT_HEADLESS",
          message: "m",
        }),
      ),
    ).toEqual(["  Unsupported: m"]);
  });
});

describe("the command's own failures exit 2 and leave nothing behind", () => {
  /** A repository root with a build marker and no Next to start. */
  function fakeRoot(withBuild: boolean): string {
    const root = scratch();
    if (withBuild) {
      mkdirSync(join(root, ".next"));
      writeFileSync(join(root, ".next", "BUILD_ID"), "test");
    }
    return root;
  }

  function workflowFile(): string {
    const file = join(scratch(), "flow.json");
    writeFileSync(file, DEFINITION);
    return file;
  }

  /** Run `main` with temporary directories created under `tmp`. */
  async function mainIn(tmp: string, argv: string[], root: string) {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.stubEnv("TMPDIR", tmp);
    const code = await main(argv, { root });
    vi.unstubAllEnvs();
    return {
      code,
      said: stderr.mock.calls.map(([line]) => String(line)).join(""),
    };
  }

  it("refuses a --cassettes path that is a file, naming it, before creating anything", async () => {
    const tmp = scratch();
    const file = workflowFile();
    const { code, said } = await mainIn(
      tmp,
      ["--cassettes", file, file],
      fakeRoot(true),
    );
    expect(code).toBe(2);
    expect(said).toContain(
      `The cassette directory ${file} does not exist or is not a directory.`,
    );
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("refuses an --output in a directory that does not exist, before running anything", async () => {
    const tmp = scratch();
    const missing = join(scratch(), "no-such-dir", "results.json");
    const { code, said } = await mainIn(
      tmp,
      ["--output", missing, workflowFile()],
      fakeRoot(true),
    );
    expect(code).toBe(2);
    expect(said).toContain("The directory for --output");
    expect(readdirSync(tmp)).toEqual([]);
  });

  it("refuses to start with no build", async () => {
    const { code, said } = await mainIn(
      scratch(),
      [workflowFile()],
      fakeRoot(false),
    );
    expect(code).toBe(2);
    expect(said).toContain("No PayPal Emulator build found.");
  });

  it("turns a thrown error into exit 2 with its message, not a stack trace and exit 1", async () => {
    const missingTmp = join(scratch(), "gone");
    const { code, said } = await mainIn(
      missingTmp,
      [workflowFile()],
      fakeRoot(true),
    );
    expect(code).toBe(2);
    expect(said).toMatch(/^The command stopped: ENOENT/m);
  });

  it("removes the run's data directory when PayPal Emulator does not boot", async () => {
    const tmp = scratch();
    const { code, said } = await mainIn(tmp, [workflowFile()], fakeRoot(true));
    expect(code).toBe(2);
    expect(said).toContain("PayPal Emulator exited before it answered.");
    expect(readdirSync(tmp)).toEqual([]);
  });
});

describe("live intent in a .env file", () => {
  /**
   * The script copied into a throwaway repository, so `.env.local` there is
   * read the way `next start` reads it: in a child process, outside the
   * test runner's NODE_ENV=test, which makes @next/env skip `.env.local`.
   */
  function runCopy(envLocal: string | null) {
    const root = scratch();
    mkdirSync(join(root, "scripts"));
    writeFileSync(
      join(root, "scripts", "workflows-run.mjs"),
      readFileSync(join(process.cwd(), "scripts", "workflows-run.mjs")),
    );
    symlinkSync(
      join(process.cwd(), "node_modules"),
      join(root, "node_modules"),
    );
    // The script boots through the test helper's shared module, imported
    // from packages/ beside scripts/ (#1201).
    symlinkSync(join(process.cwd(), "packages"), join(root, "packages"));
    if (envLocal !== null) writeFileSync(join(root, ".env.local"), envLocal);
    const flow = join(root, "flow.json");
    writeFileSync(flow, DEFINITION);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PAYPAL_EMULATOR_DATA_DIR: childDataDir,
    };
    // NODE_ENV=test would make @next/env skip .env.local, the file under
    // test, and the shell's own answers would win over the file's.
    for (const name of [
      "NODE_ENV",
      "PAYPAL_ENVIRONMENT",
      "PAYPAL_EMULATOR_ALLOW_LIVE",
      "INIT_CWD",
      "__NEXT_PROCESSED_ENV",
    ]) {
      Reflect.deleteProperty(env, name);
    }
    return spawnSync(
      process.execPath,
      [join(root, "scripts", "workflows-run.mjs"), flow],
      { cwd: root, env, encoding: "utf8" },
    );
  }

  it.each([
    [
      "PAYPAL_ENVIRONMENT=live",
      /^PAYPAL_ENVIRONMENT is live, in the shell or in a \.env file/,
    ],
    [
      "PAYPAL_EMULATOR_ALLOW_LIVE=",
      /^PAYPAL_EMULATOR_ALLOW_LIVE is set, in the shell or in a \.env file/,
    ],
  ])(
    "refuses %s in .env.local, which the child PayPal Emulator would otherwise never see",
    (line, refusal) => {
      const child = runCopy(`${line}\n`);
      expect(child.status).toBe(2);
      expect(child.stderr).toMatch(refusal);
    },
  );

  it("goes on to the build check with a .env.local that declares nothing live", () => {
    const child = runCopy("PAYPAL_ENVIRONMENT=sandbox\n");
    expect(child.status).toBe(2);
    expect(child.stderr).toMatch(/^No PayPal Emulator build found/);
  });
});
