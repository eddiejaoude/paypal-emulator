#!/usr/bin/env node
/**
 * workflows:run: run saved workflows headlessly, for local CI (#352).
 *
 *   npm run workflows:run -- [options] <workflow>...
 *
 * A <workflow> is a saved workflow id (`wf-` and twelve hex digits, read
 * from the data directory's `workflows/`), or the path of a definition file
 * (what the Workflows page exports). Every one runs in order, and the
 * process exits 0 only when every one passed.
 *
 * Isolation. Each invocation starts its OWN PayPal Emulator: `next start` from the
 * existing `.next` build, on a free loopback port, with a fresh temporary
 * data directory. So two invocations at once share no database, port,
 * idempotency key (minted per run by the runner) or cassette (copied into
 * each directory), and the developer's own PayPal Emulator and `.paypal-emulator/` are never
 * touched. The run itself goes through the thin route
 * app/api/paypal-emulator/workflows/run, which calls the same `runWorkflow` Server
 * Action as the Run button, so a headless run and an interactive one are
 * judged by one runner.
 *
 * Targets. The default is the Local emulator. `--cassettes <dir>` serves
 * strict replay from a copy of those cassettes instead, where a call with no
 * recording fails its step. `--sandbox --profile <id or label>` runs
 * against the PayPal sandbox with one stored sandbox app; both flags are
 * required, so a remote run is never the accident. PayPal Emulator has no live mode,
 * and this command refuses to start when live intent is declared, in the
 * shell or in a `.env` file `next start` would load.
 *
 * A workflow with a buyer approval step is refused (`unsupported`): nobody
 * is there to approve.
 *
 * Output. Progress goes to stderr. The results, JSON by default or JUnit XML
 * with `--format junit`, go to stdout or to `--output <file>`. Neither holds
 * a credential, a token, a request or response body, or a request header:
 * only outcomes, assertions, durations, and the ids that find a call again.
 *
 * Exit codes: 0 every workflow passed; 1 at least one failed, was refused as
 * unsupported, or could not run (including one past RUN_TIMEOUT_MS); 2 the
 * command itself failed (bad arguments, no build, PayPal Emulator did not boot, a
 * results file it could not write); 130 interrupted, with no results
 * written.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
// A default import: @next/env is a bundled CommonJS module whose exports
// Node's ESM loader cannot see by name, so `import { loadEnvConfig }` fails.
import nextEnv from "@next/env";

/** The results document's `format`, so a consumer can refuse a stray file. */
export const RESULTS_FORMAT = "paypal-emulator-workflow-results";
export const RESULTS_VERSION = 1;

/** How long PayPal Emulator may take to answer its first request. */
export const BOOT_TIMEOUT_MS = 60_000;
/**
 * How long one workflow may run. Node's fetch gives up waiting for response
 * headers after 300 s (undici `headersTimeout`), so a longer bound here would
 * never be reached.
 */
export const RUN_TIMEOUT_MS = 300_000;
/** The longest message the command adds to a result. */
const MAX_MESSAGE = 500;
/** Server output kept for the boot failure message. */
const LOG_LINES_KEPT = 200;
const LOG_LINES_SHOWN = 40;

/** The ids the workflow store mints, and the only file names it reads. */
const WORKFLOW_ID = /^wf-[0-9a-f]{12}$/;
/** The cassette file names PayPal Emulator reads (lib/cassette.ts isCassetteFileName). */
const CASSETTE_FILE = /^[\w-]+\.json$/;

const USAGE = `Usage: npm run workflows:run -- [options] <workflow>...

Runs saved PayPal Emulator workflows headlessly and exits non-zero when any fails.
<workflow> is a saved workflow id (wf-...) or the path of a definition file.

Options:
  --cassettes <dir>     strict cassette replay from <dir> instead of the emulator
  --sandbox             run against the PayPal sandbox (needs --profile)
  --profile <name>      the stored sandbox app to use, by id or label
  --data-dir <dir>      where saved workflows and sandbox apps are read from
                        (default: PAYPAL_EMULATOR_DATA_DIR, or .paypal-emulator)
  --format json|junit   results format (default: json)
  --output <file>       write results to <file> instead of stdout
  --keep-data-dir       keep the run's temporary data directory afterwards
  --help                show this message

Needs a current build: run npm run build after each PayPal Emulator update.

Exit codes:
  0    every workflow passed
  1    a workflow failed, was unsupported, or could not run (one workflow may
       run for at most ${RUN_TIMEOUT_MS / 1000} s)
  2    the command failed: bad arguments, no build, PayPal Emulator did not boot, or
       the results could not be written
  130  interrupted; no results are written`;

// ─── Arguments ───────────────────────────────────────────────────────────────

/**
 * @typedef {{
 *   workflows: string[];
 *   sandbox: boolean;
 *   profile: string | null;
 *   cassettes: string | null;
 *   dataDir: string | null;
 *   format: "json" | "junit";
 *   output: string | null;
 *   keepDataDir: boolean;
 * }} Options
 */

/**
 * @param {string[]} argv the arguments after the script name
 * @returns {{ ok: true; help: true } | { ok: true; help: false; options: Options } | { ok: false; error: string }}
 */
export function parseArgs(argv) {
  /** @type {Options} */
  const options = {
    workflows: [],
    sandbox: false,
    profile: null,
    cassettes: null,
    dataDir: null,
    format: "json",
    output: null,
    keepDataDir: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    switch (arg) {
      case "--help":
      case "-h":
        return { ok: true, help: true };
      case "--sandbox":
        options.sandbox = true;
        break;
      case "--keep-data-dir":
        options.keepDataDir = true;
        break;
      case "--profile":
      case "--cassettes":
      case "--data-dir":
      case "--format":
      case "--output": {
        const value = argv[i + 1];
        if (
          value === undefined ||
          value.startsWith("--") ||
          value.trim() === ""
        ) {
          return { ok: false, error: `${arg} needs a value.` };
        }
        i += 1;
        if (arg === "--profile") options.profile = value;
        if (arg === "--cassettes") options.cassettes = value;
        if (arg === "--data-dir") options.dataDir = value;
        if (arg === "--output") options.output = value;
        if (arg === "--format") {
          if (value !== "json" && value !== "junit") {
            return { ok: false, error: "--format must be json or junit." };
          }
          options.format = value;
        }
        break;
      }
      default:
        if (arg.startsWith("-")) {
          return {
            ok: false,
            error: `${arg} is not an option this command takes.`,
          };
        }
        options.workflows.push(arg);
    }
  }
  if (options.workflows.length === 0) {
    return {
      ok: false,
      error:
        "Name at least one workflow: a saved id (wf-...) or a definition file.",
    };
  }
  if (options.sandbox && options.profile === null) {
    return {
      ok: false,
      error:
        "--sandbox needs --profile <id or label>: name the stored sandbox app the run uses.",
    };
  }
  if (!options.sandbox && options.profile !== null) {
    return {
      ok: false,
      error:
        "--profile only applies to a sandbox run: add --sandbox, or drop --profile.",
    };
  }
  if (options.sandbox && options.cassettes !== null) {
    return {
      ok: false,
      error:
        "--cassettes replays on the Local emulator, so it cannot be combined with --sandbox.",
    };
  }
  return { ok: true, help: false, options };
}

/**
 * Why this process must not start PayPal Emulator, or null. The same two signals
 * lib/env-flags.ts `liveIntentDeclared` refuses: PayPal Emulator has no live mode,
 * and a run that was asked for one stops here rather than becoming a
 * sandbox run nobody asked for.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string | null}
 */
export function liveIntentProblem(env) {
  if (env.PAYPAL_EMULATOR_ALLOW_LIVE !== undefined) {
    return "PAYPAL_EMULATOR_ALLOW_LIVE is set, in the shell or in a .env file PayPal Emulator reads. PayPal Emulator has no live mode, so workflows run only against the Local emulator or the PayPal sandbox. Remove it, then run again.";
  }
  if (env.PAYPAL_ENVIRONMENT?.trim().toLowerCase() === "live") {
    return "PAYPAL_ENVIRONMENT is live, in the shell or in a .env file PayPal Emulator reads. PayPal Emulator has no live mode, so workflows run only against the Local emulator or the PayPal sandbox. Remove it, then run again.";
  }
  return null;
}

// ─── Inputs ──────────────────────────────────────────────────────────────────

/**
 * Each named workflow, read. A saved id is read from `<dataDir>/workflows`;
 * anything else is a definition file path. The text is not judged here:
 * PayPal Emulator parses it, the way an import does, and refuses what it must.
 *
 * @param {string[]} names
 * @param {string} dataDir absolute
 * @param {string} cwd absolute
 * @returns {{ ok: true; sources: Array<{ source: string; text: string }> } | { ok: false; error: string }}
 */
export function readSources(names, dataDir, cwd) {
  const sources = [];
  for (const name of names) {
    const path = WORKFLOW_ID.test(name)
      ? join(dataDir, "workflows", `${name}.json`)
      : resolve(cwd, name);
    try {
      sources.push({ source: name, text: readFileSync(path, "utf8") });
    } catch (err) {
      const code =
        err instanceof Error && "code" in err ? err.code : "unknown error";
      return {
        ok: false,
        error: WORKFLOW_ID.test(name)
          ? `${name} is not a saved workflow in ${dataDir} (${code}).`
          : `Could not read the definition file ${path} (${code}).`,
      };
    }
  }
  return { ok: true, sources };
}

/**
 * The stored sandbox app named by `name`, matched on its id first and then
 * on its label, from the developer's `state.json`. Only this one profile is
 * copied into the run's data directory.
 *
 * @param {string} stateText the developer's state.json
 * @param {string} name
 * @returns {{ ok: true; profile: { id: string; label: string } & Record<string, unknown> } | { ok: false; error: string }}
 */
export function findProfile(stateText, name) {
  let profiles;
  try {
    const state = JSON.parse(stateText);
    profiles = JSON.parse(state?.config?.credential_profiles ?? "[]");
  } catch {
    return {
      ok: false,
      error:
        "The data directory's state.json could not be read as PayPal Emulator's settings.",
    };
  }
  if (!Array.isArray(profiles)) profiles = [];
  const valid = profiles.filter(
    (p) => p && typeof p.id === "string" && typeof p.label === "string",
  );
  const byId = valid.find((p) => p.id === name);
  if (byId) return { ok: true, profile: byId };
  const byLabel = valid.filter((p) => p.label === name);
  if (byLabel.length === 1) return { ok: true, profile: byLabel[0] };
  if (byLabel.length > 1) {
    return {
      ok: false,
      error: `${byLabel.length} sandbox apps are labeled ${name}. Name one by its id: ${byLabel.map((p) => p.id).join(", ")}.`,
    };
  }
  return {
    ok: false,
    error:
      valid.length === 0
        ? "No sandbox app is stored in that data directory. Add one in PayPal Emulator first."
        : `No stored sandbox app has the id or label ${name}. Stored: ${valid.map((p) => p.label).join(", ")}.`,
  };
}

// ─── The isolated PayPal Emulator ─────────────────────────────────────────────────────

/** @returns {string} a workflow id in the store's own shape */
export function newWorkflowId() {
  return `wf-${randomBytes(6).toString("hex")}`;
}

/**
 * Fill a fresh data directory: PayPal Emulator's settings for the chosen target, the
 * workflows to run under freshly minted ids, and a copy of the cassettes.
 * Copies rather than links, so a run can never write into the developer's
 * own directory and two runs never share a file.
 *
 * @param {string} dir the run's data directory, already created
 * @param {{
 *   sources: Array<{ source: string; text: string }>;
 *   profile: Record<string, unknown> & { id: string } | null;
 *   cassettes: string | null;
 * }} input
 * @returns {Array<{ source: string; workflowId: string }>}
 */
export function seedDataDir(dir, { sources, profile, cassettes }) {
  /** @type {Record<string, string>} */
  const config = {};
  if (profile) {
    config.credential_profiles = JSON.stringify([profile]);
    config.active_credential_profile = profile.id;
  }
  if (cassettes) {
    config.cassette_mode = "replay";
    config.cassette_strict = "true";
    const target = join(dir, "cassettes");
    mkdirSync(target, { recursive: true });
    for (const name of readdirSync(cassettes)) {
      const from = join(cassettes, name);
      // Regular files only: a link would let the copy read outside the dir.
      if (CASSETTE_FILE.test(name) && lstatSync(from).isFile()) {
        copyFileSync(from, join(target, name));
      }
    }
  }
  writeFileSync(
    join(dir, "state.json"),
    `${JSON.stringify({ dataSource: profile ? "real" : null, config }, null, 2)}\n`,
    { mode: 0o600 },
  );

  const workflows = join(dir, "workflows");
  mkdirSync(workflows, { recursive: true });
  return sources.map(({ source, text }) => {
    const workflowId = newWorkflowId();
    writeFileSync(join(workflows, `${workflowId}.json`), text);
    return { source, workflowId };
  });
}

/**
 * The environment the run's PayPal Emulator starts with. Everything that names a
 * file or a port points into the run's own directory and port, so nothing
 * reaches the developer's PayPal Emulator: PAYPAL_EMULATOR_MOCK_URL above all, or the proxy
 * would forward offline calls to the emulator on port 2999.
 *
 * The child reads no `.env` file itself. `run` has already loaded them with
 * @next/env in production mode, as `next start` would, and that sets
 * `__NEXT_PROCESSED_ENV`, which reaches the child through the spread below;
 * `next start` calls `loadEnvConfig` without `forceReload`
 * (node_modules/next/dist/server/config.js), and @next/env returns early on
 * that marker. So `base` is everything the child sees, `.env.local`
 * included. PAYPAL_ENVIRONMENT is still blanked: the live refusal has
 * already read it, and a non-live value from `.env.local` would otherwise
 * reach the child, whose boot check warns that the variable is no longer
 * read (lib/env-flags.ts `assertNoLiveIntent`).
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ port: number; dataDir: string; sandbox: boolean }} input
 * @returns {Record<string, string | undefined>}
 */
export function paypalEmulatorEnv(base, { port, dataDir, sandbox }) {
  return {
    ...base,
    PAYPAL_ENVIRONMENT: "",
    PAYPAL_EMULATOR_OFFLINE: sandbox ? "" : "1",
    PAYPAL_EMULATOR_DATA_DIR: dataDir,
    PAYPAL_EMULATOR_CATALOG_FILE: join(dataDir, "paypal.catalog.ts"),
    PAYPAL_EMULATOR_CATALOG_LOCKFILE: join(dataDir, "paypal.catalog.lock.json"),
    PAYPAL_EMULATOR_MOCK_URL: `http://127.0.0.1:${port}/api/mock`,
  };
}

/**
 * A loopback port nothing is listening on, chosen by the operating system.
 *
 * @returns {Promise<number>}
 */
export async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  // `once` rejects on the server's `error` event, so a failed listen throws.
  await once(server, "listening");
  const address = server.address();
  server.close();
  await once(server, "close");
  if (address && typeof address === "object") return address.port;
  throw new Error("The operating system did not assign a port.");
}

/**
 * Wait until the run's PayPal Emulator is ready, or say why it never will.
 * Ready is `GET /api/paypal-emulator/ready` answering 200: the database is
 * open and the offline samples are loaded (#1258).
 *
 * @param {string} base
 * @param {{ exited: () => boolean }} child
 * @returns {Promise<string | null>} null when ready, else the reason
 */
async function waitForPayPalEmulator(base, child) {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  let last = "no answer yet";
  while (Date.now() < deadline) {
    if (child.exited()) return "PayPal Emulator exited before it answered.";
    try {
      const res = await fetch(`${base}/api/paypal-emulator/ready`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (res.ok) return null;
      last = `HTTP ${res.status}`;
    } catch (err) {
      // Not listening yet, most likely; the deadline decides when to stop,
      // and the last reason is what the timeout message reports.
      last =
        err instanceof Error ? (err.cause?.code ?? err.message) : String(err);
    }
    await delay(250);
  }
  return `PayPal Emulator did not answer within ${BOOT_TIMEOUT_MS / 1000} s (last: ${last}).`;
}

// ─── Results ─────────────────────────────────────────────────────────────────

/** @param {string} text */
function bounded(text) {
  return text.length > MAX_MESSAGE
    ? `${text.slice(0, MAX_MESSAGE)}… [truncated]`
    : text;
}

/**
 * One workflow's entry from the route's answer. 200 is a finished run,
 * passed or failed; 422 PAYPAL_EMULATOR_WORKFLOW_NOT_HEADLESS is a workflow that
 * needs a person; anything else could not run.
 *
 * @param {{ source: string; workflowId: string }} named
 * @param {number} status
 * @param {unknown} body
 */
export function entryFor(named, status, body) {
  const record = body !== null && typeof body === "object" ? body : {};
  if (
    status === 200 &&
    "steps" in record &&
    Array.isArray(record.steps) &&
    "status" in record
  ) {
    // `headlessResult` marks the step a stopped run failed on, so a failed
    // run with no failed step is one whose failure came after its last step
    // (`advanceAndSave` can leave `nextStep` at the step count when the
    // runner throws after its loop). JUnit would read that run as green, so
    // it is reported as a run that could not finish instead.
    const steps = /** @type {unknown[]} */ (record.steps);
    const namesFailedStep = steps.some(
      (step) =>
        typeof step === "object" &&
        step !== null &&
        "status" in step &&
        step.status === "failed",
    );
    if (record.status === "passed" || namesFailedStep) {
      return {
        ...named,
        status: record.status === "passed" ? "passed" : "failed",
        result: record,
      };
    }
    return {
      ...named,
      status: "error",
      message: bounded(
        `The run failed after its last step: ${JSON.stringify(
          "firstFailure" in record ? record.firstFailure : null,
        )}`,
      ),
    };
  }
  const message =
    "message" in record && typeof record.message === "string"
      ? record.message
      : `PayPal Emulator answered HTTP ${status}.`;
  return {
    ...named,
    status:
      status === 422 &&
      "name" in record &&
      record.name === "PAYPAL_EMULATOR_WORKFLOW_NOT_HEADLESS"
        ? "unsupported"
        : "error",
    message: bounded(message),
  };
}

/**
 * @param {{
 *   mode: "emulator" | "cassette-replay" | "sandbox";
 *   startedAt: string;
 *   durationMs: number;
 *   entries: Array<{ status: string }>;
 * }} input
 */
export function buildReport({ mode, startedAt, durationMs, entries }) {
  const count = (status) => entries.filter((e) => e.status === status).length;
  return {
    format: RESULTS_FORMAT,
    version: RESULTS_VERSION,
    mode,
    startedAt,
    durationMs,
    summary: {
      total: entries.length,
      passed: count("passed"),
      failed: count("failed"),
      unsupported: count("unsupported"),
      errors: count("error"),
    },
    workflows: entries,
  };
}

/** @param {{ summary: { total: number; passed: number } }} report */
export function exitCodeFor(report) {
  return report.summary.passed === report.summary.total ? 0 : 1;
}

/** @param {unknown} value */
function xml(value) {
  return (
    String(value)
      // Characters XML 1.0 cannot carry at all, even escaped.
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;")
  );
}

/** @param {number | undefined} ms */
function seconds(ms) {
  return ((ms ?? 0) / 1000).toFixed(3);
}

/**
 * What a failed step says, in one line: its first failed assertion, or the
 * error that stopped it.
 *
 * @param {{ assertions: Array<{ label: string; passed: boolean; expected: string; observed: string }>; error?: string }} step
 */
function stepFailure(step) {
  const failed = step.assertions.find((a) => !a.passed);
  if (failed) {
    return `${failed.label}: expected ${failed.expected}, observed ${failed.observed}`;
  }
  return step.error ?? "The step failed.";
}

/** @param {{ requestId?: string; logId?: string; debugId?: string }} step */
function stepIds(step) {
  return [
    step.requestId && `PayPal-Request-Id ${step.requestId}`,
    step.logId && `log ${step.logId}`,
    step.debugId && `debug id ${step.debugId}`,
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * The report as JUnit XML: one test suite per workflow and one test case per
 * step, the shape CI systems read. A workflow that could not run, or was
 * refused as unsupported, is one suite with one errored case.
 *
 * @param {ReturnType<typeof buildReport>} report
 */
export function renderJunit(report) {
  const suites = report.workflows.map((entry) => {
    if (!entry.result) {
      return [
        `  <testsuite name="${xml(entry.source)}" tests="1" failures="0" errors="1" skipped="0" time="0.000">`,
        `    <testcase classname="${xml(entry.source)}" name="Run workflow" time="0.000">`,
        `      <error type="${xml(entry.status)}" message="${xml(entry.message ?? "")}"/>`,
        "    </testcase>",
        "  </testsuite>",
      ].join("\n");
    }
    const run = entry.result;
    const failures = run.steps.filter((s) => s.status === "failed").length;
    const skipped = run.steps.filter((s) => s.status === "not-run").length;
    const cases = run.steps.map((step) => {
      const open = `    <testcase classname="${xml(run.name)}" name="${xml(`${step.number}. ${step.name}`)}" time="${seconds(step.durationMs)}"`;
      const ids = stepIds(step);
      const out = ids ? `      <system-out>${xml(ids)}</system-out>\n` : "";
      if (step.status === "failed") {
        const detail = [
          ...step.assertions.map(
            (a) =>
              `${a.passed ? "pass" : "FAIL"} ${a.label}: expected ${a.expected}, observed ${a.observed}`,
          ),
          ...(step.error ? [step.error] : []),
        ].join("\n");
        return `${open}>\n      <failure type="${xml(run.firstFailure?.index === step.number - 1 ? run.firstFailure.check : "step")}" message="${xml(stepFailure(step))}">${xml(detail)}</failure>\n${out}    </testcase>`;
      }
      if (step.status === "not-run") {
        return `${open}>\n      <skipped message="Not run: an earlier step failed."/>\n    </testcase>`;
      }
      return out ? `${open}>\n${out}    </testcase>` : `${open}/>`;
    });
    return [
      `  <testsuite name="${xml(run.name)}" tests="${run.steps.length}" failures="${failures}" errors="0" skipped="${skipped}" time="${seconds(run.durationMs)}" timestamp="${xml(run.startedAt)}">`,
      "    <properties>",
      `      <property name="source" value="${xml(entry.source)}"/>`,
      `      <property name="runId" value="${xml(run.runId)}"/>`,
      `      <property name="target" value="${xml(run.target)}"/>`,
      `      <property name="parity" value="${xml(run.parity)}"/>`,
      "    </properties>",
      ...cases,
      "  </testsuite>",
    ].join("\n");
  });
  const { summary } = report;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="PayPal Emulator workflows" tests="${report.workflows.reduce((n, e) => n + (e.result ? e.result.steps.length : 1), 0)}" failures="${report.workflows.reduce((n, e) => n + (e.result ? e.result.steps.filter((s) => s.status === "failed").length : 0), 0)}" errors="${summary.unsupported + summary.errors}" time="${seconds(report.durationMs)}" timestamp="${xml(report.startedAt)}">`,
    ...suites,
    "</testsuites>",
    "",
  ].join("\n");
}

/**
 * The progress lines for one finished workflow, as stderr shows them.
 *
 * @param {ReturnType<typeof entryFor>} entry
 * @returns {string[]}
 */
export function progressLines(entry) {
  if (!entry.result) {
    return [
      `  ${entry.status === "unsupported" ? "Unsupported" : "Could not run"}: ${entry.message}`,
    ];
  }
  const run = entry.result;
  const lines = run.steps.map((step) => {
    const mark =
      step.status === "passed" ? "✓" : step.status === "failed" ? "✗" : "·";
    const answer = step.httpStatus === undefined ? "" : `  ${step.httpStatus}`;
    const took = step.durationMs === undefined ? "" : `  ${step.durationMs} ms`;
    const head = `  ${mark} ${step.number}. ${step.name}${answer}${took}`;
    if (step.status === "not-run") return `${head}  (not run)`;
    if (step.status !== "failed") return head;
    const ids = stepIds(step);
    return `${head}\n      ${stepFailure(step)}${ids ? `\n      ${ids}` : ""}`;
  });
  const failure = run.firstFailure;
  lines.push(
    failure
      ? `  Failed at step ${failure.index + 1} (${failure.stepName}): ${failure.check}.`
      : `  Passed in ${seconds(run.durationMs)} s.`,
    `  ${run.parity}`,
  );
  return lines;
}

// ─── The command ─────────────────────────────────────────────────────────────

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** @param {string} line */
const say = (line) => process.stderr.write(`${line}\n`);

/** The exit code of a run the developer interrupted, as a shell reports it. */
const INTERRUPTED = 130;

/**
 * The command. Every failure of the command itself, thrown or refused,
 * ends here as exit 2 with one line on stderr, so 1 always means "a
 * workflow did not pass" and never "the command crashed".
 *
 * @param {string[]} argv
 * @param {{ root?: string }} [seam] the repository whose build and `.env`
 *   files are used: a test seam, the script's own repository otherwise
 * @returns {Promise<number>} the exit code
 */
export async function main(argv, { root = ROOT } = {}) {
  try {
    return await run(argv, root);
  } catch (err) {
    say(
      `The command stopped: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 2;
  }
}

/**
 * @param {string[]} argv
 * @param {string} root
 * @returns {Promise<number>}
 */
async function run(argv, root) {
  const parsed = parseArgs(argv);
  if (parsed.ok && parsed.help) {
    say(USAGE);
    return 0;
  }
  if (!parsed.ok) {
    say(`${parsed.error}\n\n${USAGE}`);
    return 2;
  }
  const { options } = parsed;
  // The .env files `next start` would load, loaded the way it loads them
  // (production mode, the shell winning over a file), so the live refusal
  // and the default data directory read what PayPal Emulator itself would read. A
  // PAYPAL_ENVIRONMENT=live in .env.local stops `npm run dev` at boot, and
  // must stop this command too rather than be blanked for the child.
  nextEnv.loadEnvConfig(root, false, {
    info: () => {},
    error: (...args) => say(args.map(String).join(" ")),
  });
  const live = liveIntentProblem(process.env);
  if (live) {
    say(live);
    return 2;
  }

  // `npm run` starts the script in the package root and leaves the shell's
  // directory in INIT_CWD, so paths the developer typed resolve there. The
  // default data directory resolves against the root, as PayPal Emulator's does.
  const typedFrom = process.env.INIT_CWD?.trim() || process.cwd();
  const developerDir = options.dataDir
    ? resolve(typedFrom, options.dataDir)
    : resolve(
        root,
        process.env.PAYPAL_EMULATOR_DATA_DIR?.trim() || ".paypal-emulator",
      );
  const cassettes = options.cassettes
    ? resolve(typedFrom, options.cassettes)
    : null;
  const output = options.output ? resolve(typedFrom, options.output) : null;
  const read = readSources(options.workflows, developerDir, typedFrom);
  if (!read.ok) {
    say(read.error);
    return 2;
  }
  let profile = null;
  if (options.sandbox) {
    let stateText;
    try {
      stateText = readFileSync(join(developerDir, "state.json"), "utf8");
    } catch {
      say(
        `No PayPal Emulator settings in ${developerDir}, so there is no sandbox app to run with.`,
      );
      return 2;
    }
    const found = findProfile(stateText, options.profile ?? "");
    if (!found.ok) {
      say(found.error);
      return 2;
    }
    profile = found.profile;
  }
  if (
    cassettes &&
    !statSync(cassettes, { throwIfNoEntry: false })?.isDirectory()
  ) {
    say(
      `The cassette directory ${cassettes} does not exist or is not a directory.`,
    );
    return 2;
  }
  // Checked before anything runs, so a results path that cannot be written
  // is not discovered after every workflow has run.
  if (
    output &&
    !statSync(dirname(output), { throwIfNoEntry: false })?.isDirectory()
  ) {
    say(`The directory for --output, ${dirname(output)}, does not exist.`);
    return 2;
  }
  if (!existsSync(join(root, ".next", "BUILD_ID"))) {
    say(
      "No PayPal Emulator build found. Run npm run build, then run this command again.",
    );
    return 2;
  }

  const mode = options.sandbox
    ? "sandbox"
    : cassettes
      ? "cassette-replay"
      : "emulator";
  const where =
    mode === "sandbox"
      ? `the PayPal sandbox with the sandbox app ${profile?.label}`
      : mode === "cassette-replay"
        ? "strict cassette replay"
        : "the Local emulator";

  /** Aborted once stopping starts: ends the boot wait and any run request. */
  const stopped = new AbortController();
  /** @type {string | null} */
  let dataDir = null;
  let child = null;
  let exited = false;
  const { promise: closed, resolve: markClosed } = Promise.withResolvers();
  /** @type {Promise<void> | undefined} */
  let stopping;
  // Once, whether the run finishes, throws, or is interrupted first.
  const stop = () =>
    (stopping ??= (async () => {
      stopped.abort();
      if (child && !exited) {
        child.kill("SIGTERM");
        const forced = setTimeout(() => child?.kill("SIGKILL"), 10_000);
        await closed;
        clearTimeout(forced);
      }
      if (dataDir === null) return;
      if (options.keepDataDir) say(`Kept the run's data directory: ${dataDir}`);
      else rmSync(dataDir, { recursive: true, force: true });
    })());
  // `on`, not `once`: a second Ctrl-C while the first stop is still
  // waiting for PayPal Emulator to exit is a no-op, rather than Node's default exit
  // with PayPal Emulator still running and the data directory still on disk.
  const interrupted = () => {
    if (stopping) return;
    say("Interrupted: stopping PayPal Emulator. No results are written.");
    void stop().then(() => process.exit(INTERRUPTED));
  };
  process.on("SIGINT", interrupted);
  process.on("SIGTERM", interrupted);

  const startedAt = new Date().toISOString();
  const started = Date.now();
  try {
    dataDir = mkdtempSync(join(tmpdir(), "paypal-emulator-workflows-"));
    const named = seedDataDir(dataDir, {
      sources: read.sources,
      profile,
      cassettes,
    });
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    say(
      `Running ${named.length} ${named.length === 1 ? "workflow" : "workflows"} on ${where}.` +
        ` Isolated PayPal Emulator on port ${port}, data directory ${dataDir}.`,
    );

    /** @type {string[]} */
    const log = [];
    const keep = (chunk) => {
      log.push(...String(chunk).split("\n").filter(Boolean));
      log.splice(0, Math.max(0, log.length - LOG_LINES_KEPT));
    };
    child = spawn(
      process.execPath,
      [
        join(root, "node_modules", "next", "dist", "bin", "next"),
        "start",
        "-p",
        String(port),
        "-H",
        "127.0.0.1",
      ],
      {
        cwd: root,
        env: paypalEmulatorEnv(process.env, {
          port,
          dataDir,
          sandbox: options.sandbox,
        }),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.once("exit", () => {
      exited = true;
      markClosed(undefined);
    });
    // A spawn that fails emits `error` and never `exit`; the boot wait
    // then reports it with this line.
    child.once("error", (err) => {
      log.push(`PayPal Emulator could not start: ${err.message}`);
      exited = true;
      markClosed(undefined);
    });

    const problem = await waitForPayPalEmulator(base, { exited: () => exited });
    if (stopped.signal.aborted) return INTERRUPTED;
    if (problem) {
      say(`${problem} Last lines of its output:`);
      for (const line of log.slice(-LOG_LINES_SHOWN)) say(`  ${line}`);
      return 2;
    }

    const entries = [];
    for (const [i, workflow] of named.entries()) {
      if (stopped.signal.aborted) return INTERRUPTED;
      say(`[${i + 1}/${named.length}] ${workflow.source}`);
      let entry;
      try {
        const res = await fetch(`${base}/api/paypal-emulator/workflows/run`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ workflowId: workflow.workflowId }),
          signal: AbortSignal.any([
            stopped.signal,
            AbortSignal.timeout(RUN_TIMEOUT_MS),
          ]),
        });
        const raw = await res.text();
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          body = {
            message: `PayPal Emulator answered HTTP ${res.status} with a body that is not JSON.`,
          };
        }
        entry = entryFor(workflow, res.status, body);
      } catch (err) {
        if (stopped.signal.aborted) return INTERRUPTED;
        entry = entryFor(workflow, 0, {
          message:
            err instanceof Error && err.name === "TimeoutError"
              ? `The run did not finish within ${RUN_TIMEOUT_MS / 1000} s, the most one workflow may take.`
              : `PayPal Emulator did not answer: ${err instanceof Error ? err.message : String(err)}.`,
        });
      }
      if (entry.result) say(`  ${entry.result.name}`);
      for (const line of progressLines(entry)) say(line);
      entries.push(entry);
    }

    const report = buildReport({
      mode,
      startedAt,
      durationMs: Date.now() - started,
      entries,
    });
    const { summary } = report;
    say(
      `Workflows: ${summary.passed} passed, ${summary.failed} failed, ` +
        `${summary.unsupported} unsupported, ${summary.errors} could not run.`,
    );
    const text =
      options.format === "junit"
        ? renderJunit(report)
        : `${JSON.stringify(report, null, 2)}\n`;
    // An interrupt that landed after the last workflow still leaves the
    // previous results file alone, as the interrupt message promised.
    if (stopped.signal.aborted) return INTERRUPTED;
    if (output) {
      writeFileSync(output, text);
      say(`Results written to ${output}.`);
    } else {
      process.stdout.write(text);
    }
    return exitCodeFor(report);
  } finally {
    await stop();
    process.removeListener("SIGINT", interrupted);
    process.removeListener("SIGTERM", interrupted);
  }
}

// realpath, as scripts/check-node-version.mjs explains: Node resolves
// symlinks in `import.meta.url` and not in argv, so from a checkout under a
// symlinked path the plain compare is false, nothing runs, and a CI step
// that asked for workflows exits 0 having run none.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = await main(process.argv.slice(2));
}
