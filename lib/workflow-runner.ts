import "server-only";

/**
 * Running a saved workflow (#361): one run, advanced step by step, paused at
 * a buyer approval, resumed, and retried from its first failure.
 *
 * Everything the runner touches outside itself arrives through `RunnerPorts`
 * (dependency injection), so the rules below are unit-tested without a
 * server: the Server Action (app/actions/workflow.ts) wires the ports to
 * PayPal Emulator's own recording proxy, the webhook store, the published catalog and
 * the compatibility matrix.
 *
 * A run is a plain JSON value. It carries a snapshot of the definition it
 * started with, the variables extracted so far, and the idempotency key of
 * every step that earned one, so a resume or a retry continues THAT run: a
 * definition edited in between cannot change the steps still to come, and a
 * retried capture sends the key its first attempt sent, which PayPal answers
 * with the first attempt's result instead of charging twice
 * (https://developer.paypal.com/reference/guidelines/idempotency/).
 *
 * What a run records is what the log records: the request after redaction,
 * with no Authorization at all, and the answer after redaction, truncated for
 * storage. Values are extracted from the redacted answer, so a later step
 * can never be handed a credential the log would have masked.
 */

import { CASSETTE_MISS_STATUS } from "@/lib/cassette";
import { matrixRowFor } from "@/lib/emulator/compatibility-matrix";
import { bodyViolations } from "@/lib/emulator/openapi/schema";
import { SHAPE_NAMED_ISSUES } from "@/lib/emulator/validate";
import { redactForStorage } from "@/lib/redact";
import {
  approvalUrlProblem,
  evaluateSyncAssertion,
  extractValue,
  parseResponseJson,
  renderJson,
  renderTemplate,
  REQUEST_ID_HEADER,
  stepPathProblem,
  templateVariables,
  type Assertion,
  type AssertionResult,
  type RequestStep,
  type StepResponse,
  type WorkflowDefinition,
} from "@/lib/workflow";
import {
  headerProblem,
  isMutating,
  pathParameterProblem,
} from "@/lib/explorer/request";
import type { TestLabTarget } from "@/lib/test-lab";

/** How much of each answer a run keeps: enough to read, the log has the rest. */
export const MAX_RESPONSE_STORED = 4_000;

/** How often a webhook assertion looks for its delivery. */
export const WEBHOOK_POLL_MS = 500;

/** The failure label of the offline capability check. */
const CAPABILITY_CHECK = "Capability";

export type RunStatus = "running" | "paused" | "passed" | "failed";

export type StepStatus =
  "not-run" | "passed" | "failed" | "paused" | "approved";

/** One step's latest attempt, as the run page shows it. */
export interface StepRecord {
  name: string;
  kind: "request" | "approval";
  status: StepStatus;
  /** How many times this step has been sent in this run. */
  attempts: number;
  /** The request as sent, redacted, with no Authorization header. */
  request?: {
    method: string;
    path: string;
    headers: Record<string, string>;
    body?: string;
  };
  response?: {
    status: number;
    body: string;
    durationMs: number;
    debugId?: string;
  };
  /** The idempotency key sent, stable across this run's retries. */
  requestId?: string;
  /**
   * When this run first sent the step (UTC ISO), kept across retries like
   * `requestId`. A webhook assertion only counts deliveries stored at or
   * after it: an earlier run's delivery is not this run's, and a retry that
   * replays the first attempt's key causes no new one (#1263).
   */
  sentAt?: string;
  /** The API Requests row the call was recorded as. */
  logId?: string;
  extracted: Record<string, string>;
  assertions: AssertionResult[];
  /** Why the step could not run or finish, when that is not an assertion. */
  error?: string;
  /** Which target answered, and what that is evidence of. */
  evidence?: string;
  /** The approval link a paused run shows. */
  approvalUrl?: string;
}

/** The first thing that went wrong, stated so it can be acted on. */
export interface FirstFailure {
  index: number;
  stepName: string;
  /** What failed: the assertion's label, or what stopped the step. */
  check: string;
  expected?: string;
  observed: string;
  logId?: string;
  requestId?: string;
}

export interface WorkflowRun {
  id: string;
  workflowId: string;
  workflowName: string;
  target: TestLabTarget;
  status: RunStatus;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  definition: WorkflowDefinition;
  /**
   * While running: when the advance that set it can no longer be going
   * (`beginAdvance`). Absent in every other state.
   */
  staleAfter?: string;
  variables: Record<string, string>;
  /** Keyed by step index, as a string: the key each mutating step sends. */
  requestIds: Record<string, string>;
  /** The step the run continues from. */
  nextStep: number;
  steps: StepRecord[];
  firstFailure?: FirstFailure;
}

/** What the runner sends. */
export interface OutgoingRequest {
  method: string;
  /** Path under the proxy, query included. */
  path: string;
  headers: Record<string, string>;
  body?: string;
}

/** What came back, or why nothing did. */
export type SendResult =
  | {
      ok: true;
      status: number;
      /** Lowercase names. */
      headers: Record<string, string>;
      body: string;
      durationMs: number;
    }
  | { ok: false; error: string };

/** A stored delivery, as a webhook assertion reads it. */
export interface WebhookObservation {
  id: string;
  type: string;
  /** Whether the developer's handler answered 2xx. */
  forwarded: boolean;
  /** Forward attempts made so far. */
  attempts: number;
  /** The last attempt's HTTP status, null for a network failure. */
  lastStatus: number | null;
}

/** What PayPal Emulator knows about serving one operation. */
export interface StepCapability {
  /** False when the emulator has no route for it. */
  servedOffline: boolean;
  /** The recorded sandbox comparison, or null when none is recorded. */
  sandboxComparison: string | null;
}

export interface RunnerPorts {
  send(request: OutgoingRequest): Promise<SendResult>;
  /**
   * The newest delivery of `eventType` naming `resourceId` that PayPal
   * Emulator stored at or after `since` (a UTC ISO instant), or null.
   */
  findWebhook(
    eventType: string,
    resourceId: string,
    since: string,
  ): Promise<WebhookObservation | null>;
  sleep(ms: number): Promise<void>;
  now(): number;
  nowIso(): string;
  newRequestId(): string;
  /** Whether PayPal documents `PayPal-Request-Id` for this operation. */
  supportsRequestId(method: string, path: string): boolean;
  capability(method: string, path: string): StepCapability;
  /**
   * Store the run as it stands. Called before each request goes out and
   * after each step, so a PayPal Emulator that stops mid-advance leaves on disk the
   * step that was in flight and the idempotency key it sent.
   */
  save(run: WorkflowRun): Promise<void>;
}

/**
 * PayPal Emulator's answer to `RunnerPorts.capability`: the compatibility matrix
 * (lib/emulator/compatibility-matrix.ts), which is where the repository
 * records whether the emulator serves an operation and whether a
 * credentialed run has compared it with the sandbox. A template segment such
 * as `{{order_id}}` only ever matches the matrix's own braced segments, so
 * the check works on a definition as written as well as on a rendered path.
 */
export function matrixCapability(method: string, path: string): StepCapability {
  const segments = (path.split("?")[0] ?? "").split("/").filter(Boolean);
  const row = matrixRowFor(method, segments);
  return {
    servedOffline: row?.servedOffline ?? false,
    sandboxComparison:
      row?.sandbox.kind === "compared"
        ? `${row.sandbox.commit} on ${row.sandbox.date}`
        : null,
  };
}

/** An empty record for a step that has not run. */
function notRun(step: WorkflowDefinition["steps"][number]): StepRecord {
  return {
    name: step.name,
    kind: step.kind,
    status: "not-run",
    attempts: 0,
    extracted: {},
    assertions: [],
  };
}

/** A new run, not yet started. */
export function createRun(input: {
  id: string;
  workflowId: string;
  definition: WorkflowDefinition;
  target: TestLabTarget;
  startedAt: string;
  builtIns: { returnUrl: string; cancelUrl: string };
}): WorkflowRun {
  return {
    id: input.id,
    workflowId: input.workflowId,
    workflowName: input.definition.name,
    target: input.target,
    status: "running",
    startedAt: input.startedAt,
    updatedAt: input.startedAt,
    definition: input.definition,
    variables: {
      "run.id": input.id,
      "paypal-emulator.return_url": input.builtIns.returnUrl,
      "paypal-emulator.cancel_url": input.builtIns.cancelUrl,
    },
    requestIds: {},
    nextStep: 0,
    steps: input.definition.steps.map(notRun),
  };
}

/**
 * What a result of this step is evidence of. Offline, an answer is the
 * emulator's, and the matrix says whether anything has compared that
 * operation with the sandbox; a run never claims sandbox parity for a step
 * that has only emulator evidence behind it.
 */
function evidenceFor(
  target: TestLabTarget,
  capability: StepCapability,
): string {
  if (target === "sandbox") return "Answered by the PayPal sandbox.";
  return capability.sandboxComparison
    ? "Answered by the Local emulator. A sandbox comparison of this " +
        `operation is recorded (${capability.sandboxComparison}).`
    : "Answered by the Local emulator only. No sandbox comparison of this " +
        "operation is recorded, so a pass here is not evidence of sandbox " +
        "behavior.";
}

/**
 * The run-level parity statement. Offline, it counts the request steps with
 * no recorded sandbox comparison, because "passed" on its own would read as
 * "works on PayPal" and the evidence does not say that.
 */
export function parityNote(
  run: WorkflowRun,
  capability: RunnerPorts["capability"],
): string {
  if (run.target === "sandbox") {
    return "Every request in this run was answered by the PayPal sandbox.";
  }
  const requests = run.definition.steps.filter(
    (step): step is RequestStep => step.kind === "request",
  );
  const unverified = requests.filter(
    (step) => capability(step.method, step.path).sandboxComparison === null,
  ).length;
  if (unverified === 0) {
    return (
      "Every operation in this run has a recorded sandbox comparison, but " +
      "these answers are still the Local emulator's."
    );
  }
  return (
    `${unverified} of ${requests.length} request ` +
    `${requests.length === 1 ? "step has" : "steps have"} no recorded ` +
    "sandbox comparison, so this run is emulator evidence for them, not " +
    "sandbox parity."
  );
}

function fail(
  run: WorkflowRun,
  index: number,
  failure: Omit<FirstFailure, "index" | "stepName">,
): void {
  if (run.firstFailure) return;
  run.firstFailure = {
    index,
    stepName: run.steps[index]?.name ?? `Step ${index + 1}`,
    ...failure,
  };
}

/**
 * The capability check a run makes before it sends anything: offline, a step
 * whose operation the emulator does not serve would only ever answer 404, so
 * the run stops at the start and says which step and why.
 */
function preflight(run: WorkflowRun, ports: RunnerPorts): boolean {
  if (run.target !== "emulator") return true;
  for (const [index, step] of run.definition.steps.entries()) {
    if (step.kind !== "request") continue;
    if (ports.capability(step.method, step.path).servedOffline) continue;
    const record = run.steps[index];
    if (!record) continue;
    record.status = "failed";
    record.error =
      `The Local emulator does not serve ${step.method} ` +
      `${step.path.split("?")[0]}, so this workflow cannot run offline. Switch ` +
      "to the PayPal sandbox to run it.";
    fail(run, index, {
      check: CAPABILITY_CHECK,
      expected: "an operation the Local emulator serves",
      observed: record.error,
    });
    return false;
  }
  return true;
}

/**
 * Poll for the delivery a step caused: the newest of the asserted type naming
 * the resource, stored at or after `since` (the step's `sentAt`), so a
 * delivery from an earlier run cannot answer for this one.
 */
async function waitForWebhook(
  assertion: Extract<Assertion, { kind: "webhook" }>,
  resourceId: string,
  since: string,
  target: TestLabTarget,
  ports: RunnerPorts,
): Promise<AssertionResult> {
  const label = `Webhook ${assertion.eventType}`;
  const expected =
    assertion.handler === "any"
      ? `delivered within ${assertion.withinMs} ms`
      : assertion.handler === "accepted"
        ? `delivered within ${assertion.withinMs} ms and accepted by your handler`
        : `delivered within ${assertion.withinMs} ms and refused by your handler`;
  const deadline = ports.now() + assertion.withinMs;
  let seen: WebhookObservation | null = null;
  for (;;) {
    seen = await ports.findWebhook(assertion.eventType, resourceId, since);
    // A delivery the handler has not answered yet is not a verdict on the
    // handler, so an assertion about it keeps waiting for the attempt.
    const settled =
      seen !== null && (assertion.handler === "any" || seen.attempts > 0);
    if (settled || ports.now() >= deadline) break;
    await ports.sleep(WEBHOOK_POLL_MS);
  }
  if (seen === null) {
    return {
      label,
      passed: false,
      expected,
      observed:
        `no ${assertion.eventType} naming ${resourceId} arrived in time` +
        (target === "sandbox"
          ? ". Sandbox deliveries reach PayPal Emulator through the tunnel or the " +
            "poller: check the Webhooks page"
          : ""),
    };
  }
  const handled =
    seen.attempts === 0
      ? "not forwarded to a handler"
      : seen.forwarded
        ? `accepted by your handler (${seen.lastStatus ?? "no status"})`
        : `refused by your handler (${seen.lastStatus ?? "no answer"})`;
  const passed =
    assertion.handler === "any" ||
    (assertion.handler === "accepted" && seen.forwarded) ||
    (assertion.handler === "rejected" && seen.attempts > 0 && !seen.forwarded);
  return {
    label,
    passed,
    expected,
    observed: `delivered ${seen.id}, ${handled}`,
  };
}

function schemaResult(
  assertion: Extract<Assertion, { kind: "schema" }>,
  json: unknown,
): AssertionResult {
  const label = "Response schema";
  const expected = "matches the stated schema";
  if (json === undefined) {
    return { label, passed: false, expected, observed: "the body is not JSON" };
  }
  const violations = bodyViolations(
    assertion.schema,
    json,
    {},
    SHAPE_NAMED_ISSUES,
  );
  return {
    label,
    passed: violations.length === 0,
    expected,
    observed:
      violations.length === 0
        ? "matches"
        : violations
            .slice(0, 3)
            .map((v) => `${v.field || "/"} ${v.issue}`)
            .join("; ") +
          (violations.length > 3 ? `; and ${violations.length - 3} more` : ""),
  };
}

/** Run one request step. Returns whether it passed. */
async function runRequestStep(
  run: WorkflowRun,
  index: number,
  step: RequestStep,
  ports: RunnerPorts,
): Promise<boolean> {
  // The key an earlier attempt of this step sent, read before this attempt
  // replaces its record: a minted key lives on the run, an author's explicit
  // one on the previous record.
  const earlierKey =
    run.requestIds[String(index)] ?? run.steps[index]?.requestId;
  // Read here for the same reason: this attempt's record replaces it.
  const earlierSentAt = run.steps[index]?.sentAt;
  const record: StepRecord = {
    ...notRun(step),
    attempts: (run.steps[index]?.attempts ?? 0) + 1,
  };
  run.steps[index] = record;

  const stop = (check: string, observed: string, expected?: string) => {
    record.status = "failed";
    record.error = observed;
    fail(run, index, {
      check,
      observed,
      ...(expected === undefined ? {} : { expected }),
    });
    return false;
  };
  const missingSentence = (missing: string[]) =>
    `${missing.map((name) => `{{${name}}}`).join(", ")} ` +
    `${missing.length === 1 ? "has" : "have"} no value: the step that ` +
    "extracts it did not run or did not find it.";

  const path = renderTemplate(step.path, run.variables, encodeURIComponent);
  if (!path.ok) return stop("Variables", missingSentence(path.missing));
  // Each value substituted into the PATH (not the query) is a path
  // parameter, refused for the reasons the Explorer refuses one
  // (pathParameterProblem): an empty value collapses a segment, and a value
  // of only dots survives encodeURIComponent and is resolved away by the URL
  // parser before the proxy sees it, so the call recorded would not be the
  // call this record shows.
  for (const name of templateVariables(step.path.split("?")[0] ?? "")) {
    const problem = pathParameterProblem(`{{${name}}}`, run.variables[name]);
    if (problem) return stop("Path", problem);
  }
  const pathProblem = stepPathProblem(path.value);
  if (pathProblem) return stop("Path", pathProblem);

  const headers: Record<string, string> = {};
  for (const [name, template] of Object.entries(step.headers)) {
    const value = renderTemplate(template, run.variables);
    if (!value.ok) return stop("Variables", missingSentence(value.missing));
    const problem = headerProblem(name, value.value);
    if (problem) return stop("Header", problem);
    headers[name] = value.value;
  }

  let body: string | undefined;
  if (step.body !== undefined) {
    const rendered = renderJson(step.body, run.variables);
    if (!rendered.ok)
      return stop("Variables", missingSentence(rendered.missing));
    body = JSON.stringify(rendered.value);
    headers["Content-Type"] = "application/json";
  }

  // The idempotency key: minted once per run for a mutating operation PayPal
  // documents it for, and reused by every retry of this step in this run. A
  // key the author set explicitly is theirs and is sent as written.
  const explicitKey = Object.keys(headers).some(
    (name) => name.toLowerCase() === REQUEST_ID_HEADER.toLowerCase(),
  );
  if (
    !explicitKey &&
    isMutating(step.method) &&
    ports.supportsRequestId(step.method, path.value)
  ) {
    const key = (run.requestIds[String(index)] ??= ports.newRequestId());
    headers[REQUEST_ID_HEADER] = key;
  }
  const sentKey = Object.entries(headers).find(
    ([name]) => name.toLowerCase() === REQUEST_ID_HEADER.toLowerCase(),
  )?.[1];
  if (sentKey) record.requestId = sentKey;
  // A retry that resends an earlier attempt's key is a replay if that
  // attempt reached PayPal, and a replay of a create, capture or refund
  // answers 200 where the first call answered 201 (lib/emulator/
  // idempotent-replay.ts, ORDERS_CAPTURE_200 and its siblings; measured on
  // the sandbox for the order create, see checkoutExampleWorkflow). A 201
  // assertion on that step would then fail the retry that exists to avoid
  // a second charge, so it accepts the 200 and says why.
  const replayed =
    record.attempts > 1 && sentKey !== undefined && sentKey === earlierKey;

  // On disk before it goes out: if PayPal Emulator stops while this call is in
  // flight, the stored run names THIS step and carries the key on the wire,
  // so a retry resends it and PayPal answers with the first call's result
  // rather than acting twice (settleStaleRun). `sentAt` is taken before the
  // call, so a delivery the call causes can never be stored before it.
  const sentAt = earlierSentAt ?? ports.nowIso();
  record.sentAt = sentAt;
  await ports.save(run);
  const capability = ports.capability(step.method, path.value);
  record.evidence = evidenceFor(run.target, capability);

  const sent = await ports.send({
    method: step.method,
    path: path.value,
    headers,
    ...(body === undefined ? {} : { body }),
  });

  const redacted = redactForStorage({
    path: path.value,
    requestBody: body ?? "",
    responseBody: sent.ok ? sent.body : "",
  });
  record.request = {
    method: step.method,
    path: path.value,
    headers,
    ...(body === undefined ? {} : { body: redacted.requestBody }),
  };
  if (!sent.ok) return stop("Request", sent.error);

  const logId = sent.headers["x-paypal-emulator-log-id"];
  if (logId) record.logId = logId;
  const debugId = sent.headers["paypal-debug-id"];
  record.response = {
    status: sent.status,
    body:
      redacted.responseBody.length > MAX_RESPONSE_STORED
        ? `${redacted.responseBody.slice(0, MAX_RESPONSE_STORED)}… [truncated]`
        : redacted.responseBody,
    durationMs: sent.durationMs,
    ...(debugId ? { debugId } : {}),
  };

  // Strict cassette replay that finds no recording answers 599 instead of
  // falling through to the emulator (lib/cassette.ts). That answer is
  // PayPal Emulator's refusal, not a target's, so the step fails on it whatever its
  // assertions say: a step with no status assertion would otherwise pass on
  // an answer nothing gave (#352).
  if (
    sent.status === CASSETTE_MISS_STATUS &&
    sent.headers["x-paypal-emulator-cassette"] === "miss"
  ) {
    return stop(
      "Cassette",
      `No recording matches ${step.method} ${path.value.split("?")[0]}, and ` +
        "strict replay refuses to fall through to the emulator. Record this " +
        "call in a sandbox session, or turn strict replay off.",
      "a recorded answer",
    );
  }

  const response: StepResponse = {
    status: sent.status,
    headers: sent.headers,
    body: redacted.responseBody,
    durationMs: sent.durationMs,
  };
  const json = parseResponseJson(redacted.responseBody);

  // Extraction first, so this step's own assertions can name what it just
  // returned; a value that is not there is a failure of the step, not a
  // silent empty string handed to the next one.
  const extractionProblems: string[] = [];
  for (const extraction of step.extract) {
    const result = extractValue(extraction, response, json);
    if (result.ok) {
      record.extracted[extraction.variable] = result.value;
      run.variables[extraction.variable] = result.value;
    } else {
      extractionProblems.push(
        `Could not extract ${extraction.variable}: ${result.reason}.`,
      );
    }
  }

  for (const assertion of step.assert) {
    const sync = evaluateSyncAssertion(
      assertion,
      response,
      json,
      run.variables,
    );
    if (sync) {
      record.assertions.push(
        replayed &&
          assertion.kind === "status" &&
          assertion.equals === 201 &&
          response.status === 200
          ? {
              ...sync,
              passed: true,
              expected: "201, or 200 for a replay",
              observed:
                "200 (a replay: an earlier attempt of this step sent the " +
                "same PayPal-Request-Id)",
            }
          : sync,
      );
      continue;
    }
    if (assertion.kind === "schema") {
      record.assertions.push(schemaResult(assertion, json));
      continue;
    }
    if (assertion.kind !== "webhook") continue;
    const label = `Webhook ${assertion.eventType}`;
    // Waiting out a delivery window for a step that has already failed only
    // delays the answer the developer needs: its call did not do what the
    // webhook would report.
    if (record.assertions.some((result) => !result.passed)) {
      record.assertions.push({
        label,
        passed: false,
        expected: "checked after the step's other assertions pass",
        observed: "not checked: an earlier assertion on this step failed",
      });
      continue;
    }
    const resourceId = renderTemplate(assertion.resourceId, run.variables);
    if (!resourceId.ok) {
      record.assertions.push({
        label,
        passed: false,
        expected: "a resource id to match deliveries on",
        observed: missingSentence(resourceId.missing),
      });
      continue;
    }
    record.assertions.push(
      await waitForWebhook(
        assertion,
        resourceId.value,
        sentAt,
        run.target,
        ports,
      ),
    );
  }

  const failed = record.assertions.find((result) => !result.passed);
  if (failed || extractionProblems.length > 0) {
    record.status = "failed";
    if (extractionProblems.length > 0) {
      record.error = extractionProblems.join(" ");
    }
    fail(
      run,
      index,
      failed
        ? {
            check: failed.label,
            expected: failed.expected,
            observed: failed.observed,
            ...(record.logId ? { logId: record.logId } : {}),
            ...(record.requestId ? { requestId: record.requestId } : {}),
          }
        : {
            check: "Extraction",
            observed: extractionProblems.join(" "),
            ...(record.logId ? { logId: record.logId } : {}),
            ...(record.requestId ? { requestId: record.requestId } : {}),
          },
    );
    return false;
  }
  record.status = "passed";
  return true;
}

/**
 * Advance a run from `nextStep` until it pauses for a buyer, stops on a
 * failure, or runs out of steps. Mutates and returns `run`.
 */
export async function advanceRun(
  run: WorkflowRun,
  ports: RunnerPorts,
): Promise<WorkflowRun> {
  run.status = "running";
  if (run.nextStep === 0 && !preflight(run, ports)) {
    return finish(run, ports);
  }

  while (run.nextStep < run.definition.steps.length) {
    const index = run.nextStep;
    const step = run.definition.steps[index];
    if (!step) break;

    if (step.kind === "approval") {
      const record: StepRecord = { ...notRun(step), attempts: 1 };
      run.steps[index] = record;
      const url = renderTemplate(step.url, run.variables);
      const problem = url.ok
        ? approvalUrlProblem(url.value)
        : `${url.missing.map((name) => `{{${name}}}`).join(", ")} has no ` +
          "value: the step that extracts the approval link did not run or " +
          "did not find it.";
      if (problem) {
        record.status = "failed";
        record.error = problem;
        fail(run, index, { check: "Approval link", observed: problem });
        return finish(run, ports);
      }
      if (url.ok) record.approvalUrl = url.value;
      record.status = "paused";
      run.status = "paused";
      run.updatedAt = ports.nowIso();
      delete run.staleAfter;
      return run;
    }

    const passed = await runRequestStep(run, index, step, ports);
    run.nextStep = index + 1;
    if (!passed && !step.continueOnFailure) break;
    // The outcome on disk before the next step starts, so a stop in between
    // never reads as this step still running.
    await ports.save(run);
  }
  return finish(run, ports);
}

function finish(run: WorkflowRun, ports: RunnerPorts): WorkflowRun {
  run.status = run.firstFailure ? "failed" : "passed";
  run.updatedAt = ports.nowIso();
  run.finishedAt = run.updatedAt;
  delete run.staleAfter;
  return run;
}

/**
 * Slack on top of the waits an advance can make: the store writes around
 * it, and a webhook poll that overshoots its window by one interval.
 */
const STALE_MARGIN_MS = 30_000;

/**
 * Mark a run as about to advance, and when that advance can no longer be
 * going: from `nextStep` to the next approval or the end, each request step
 * waits at most `requestTimeoutMs` for its answer and then each webhook
 * assertion for its window. A run still marked running after that was left
 * by a PayPal Emulator that stopped mid-run (`settleStaleRun`).
 */
export function beginAdvance(
  run: WorkflowRun,
  nowMs: number,
  requestTimeoutMs: number,
): void {
  let longest = STALE_MARGIN_MS;
  for (const step of run.definition.steps.slice(run.nextStep)) {
    if (step.kind === "approval") break;
    longest += requestTimeoutMs;
    for (const assertion of step.assert) {
      if (assertion.kind === "webhook") longest += assertion.withinMs;
    }
  }
  run.status = "running";
  run.staleAfter = new Date(nowMs + longest).toISOString();
}

/**
 * A run as it should be read. One stored as running past its `staleAfter`
 * is not running: the process advancing it stopped (PayPal Emulator restarted or was
 * closed mid-wait) before it could save an outcome, and nothing will. The
 * runner saves the run before each call goes out and after each step
 * (`RunnerPorts.save`), so `nextStep` is the step that was in flight and
 * `requestIds` holds the key that call sent. The run reads as failed on that
 * step, with check `PayPal Emulator`, so it can be retried instead of answering
 * "already running" forever.
 */
export function settleStaleRun(run: WorkflowRun, nowMs: number): WorkflowRun {
  if (
    run.status !== "running" ||
    run.staleAfter === undefined ||
    Date.parse(run.staleAfter) > nowMs
  ) {
    return run;
  }
  const settledAt = run.staleAfter;
  const index = run.nextStep;
  const step = run.definition.steps[index];
  if (!step) {
    // Every step's outcome was saved and only the run's own was not: it
    // reads as finish() would have left it.
    const finished: WorkflowRun = {
      ...run,
      status: run.firstFailure ? "failed" : "passed",
      updatedAt: settledAt,
      finishedAt: settledAt,
    };
    delete finished.staleAfter;
    return finished;
  }

  const minted = run.requestIds[String(index)];
  // The key the in-flight call carried: a minted one lives on the run, an
  // author's explicit one on the record saved before the call went out. Kept
  // on the settled record so a retry that resends it reads as a replay.
  const sentKey = minted ?? run.steps[index]?.requestId;
  const explicit =
    step.kind === "request" &&
    Object.keys(step.headers).some(
      (name) => name.toLowerCase() === REQUEST_ID_HEADER.toLowerCase(),
    );
  const stopped = "PayPal Emulator stopped (it was restarted or closed)";
  // A step that earns a key has it saved before its call goes out, so no
  // saved key means either a call PayPal documents no key for, or a call
  // that never went out.
  const observed =
    step.kind === "approval"
      ? `${stopped} before the run paused here for the buyer. A retry ` +
        "pauses it here again."
      : `${stopped} while this step was running, so its answer was never ` +
        "recorded. " +
        (minted !== undefined
          ? "A retry resends this step's PayPal-Request-Id, so PayPal " +
            "answers it with the first call's result if that call arrived."
          : explicit
            ? "A retry sends the PayPal-Request-Id this step's definition sets."
            : "No PayPal-Request-Id was saved for it, so a retry sends it " +
              "as a new call: PayPal documents no key for this call, or it " +
              "had not gone out yet.");
  const settled: WorkflowRun = {
    ...run,
    status: "failed",
    updatedAt: settledAt,
    finishedAt: settledAt,
    steps: run.steps.map((stored, i) =>
      i === index
        ? {
            ...notRun(step),
            // Counted when it was saved going out, so not counted again.
            attempts: stored.attempts,
            ...(sentKey === undefined ? {} : { requestId: sentKey }),
            ...(stored.sentAt === undefined ? {} : { sentAt: stored.sentAt }),
            status: "failed",
            error: observed,
          }
        : stored,
    ),
    firstFailure: run.firstFailure ?? {
      index,
      stepName: step.name,
      check: "PayPal Emulator",
      observed,
      ...(sentKey === undefined ? {} : { requestId: sentKey }),
    },
  };
  delete settled.staleAfter;
  return settled;
}

export type TransitionResult =
  { ok: true; run: WorkflowRun } | { ok: false; error: string };

/**
 * Continue a run paused at a buyer approval. The approval step is recorded as
 * approved on the developer's word: the next step's own assertions are what
 * say whether the buyer really did, the way a capture of an unapproved order
 * answers 422 ORDER_NOT_APPROVED.
 */
export function resumeRun(run: WorkflowRun, nowIso: string): TransitionResult {
  if (run.status !== "paused") {
    return {
      ok: false,
      error:
        run.status === "running"
          ? "This run is already running. Wait for it to finish, then reload the page."
          : "This run is not waiting for an approval, so there is nothing to resume. Start a new run instead.",
    };
  }
  const record = run.steps[run.nextStep];
  if (record) record.status = "approved";
  run.nextStep += 1;
  run.status = "running";
  run.updatedAt = nowIso;
  return { ok: true, run };
}

/**
 * Prepare a failed run to be retried from its first failure. Variables and
 * idempotency keys are kept, so a retried mutating step sends the key its
 * first attempt sent. The steps after the failure are reset to not run,
 * keeping their attempt count and `sentAt`: a step that ran under
 * `continueOnFailure` replays its key on the retry and causes no new
 * delivery, so its webhook assertion must still see the first one (#1263).
 */
export function retryRun(run: WorkflowRun, nowIso: string): TransitionResult {
  if (run.status !== "failed" || !run.firstFailure) {
    return {
      ok: false,
      error:
        run.status === "running"
          ? "This run is already running. Wait for it to finish, then reload the page."
          : "Only a failed run can be retried. Start a new run instead.",
    };
  }
  // A run's target is fixed when it starts, so a step the emulator does not
  // serve fails the same way however often it is retried.
  if (run.firstFailure.check === CAPABILITY_CHECK) {
    return {
      ok: false,
      error:
        "This run cannot be retried: the Local emulator does not serve one " +
        "of its steps. Switch to the PayPal sandbox and start a new run.",
    };
  }
  const from = run.firstFailure.index;
  for (let i = from + 1; i < run.steps.length; i += 1) {
    const step = run.definition.steps[i];
    const stored = run.steps[i];
    if (step) {
      run.steps[i] = {
        ...notRun(step),
        attempts: stored?.attempts ?? 0,
        ...(stored?.sentAt === undefined ? {} : { sentAt: stored.sentAt }),
      };
    }
  }
  delete run.firstFailure;
  delete run.finishedAt;
  run.nextStep = from;
  run.status = "running";
  run.updatedAt = nowIso;
  return { ok: true, run };
}

// ─── Headless runs ───────────────────────────────────────────────────────────

/** The longest text a headless result carries in any one field (#352). */
export const MAX_HEADLESS_TEXT = 500;

function bounded(text: string): string {
  return text.length > MAX_HEADLESS_TEXT
    ? `${text.slice(0, MAX_HEADLESS_TEXT)}… [truncated]`
    : text;
}

/**
 * Why a workflow cannot run without a person, or null when it can. A buyer
 * approval happens in a browser and a headless run has nobody to approve, so
 * the command refuses the workflow and names the steps rather than claim it
 * ran headlessly or approve on the buyer's behalf.
 */
export function headlessRefusal(definition: WorkflowDefinition): string | null {
  const approvals = definition.steps.flatMap((step, index) =>
    step.kind === "approval" ? [`${index + 1} (${step.name})`] : [],
  );
  if (approvals.length === 0) return null;
  return (
    `${approvals.length === 1 ? "Step" : "Steps"} ${approvals.join(", ")} ` +
    `${approvals.length === 1 ? "waits" : "wait"} for a buyer to approve in ` +
    "a browser, so this workflow cannot run headlessly. Run it from the " +
    "Workflows page, where the run pauses for the approval."
  );
}

/** One step of a headless result: outcomes and ids, never a payload. */
export interface HeadlessStep {
  /** From 1, as the run page numbers steps. */
  number: number;
  name: string;
  kind: "request" | "approval";
  status: StepStatus;
  method?: string;
  /** The path sent, without its query string. */
  path?: string;
  httpStatus?: number;
  durationMs?: number;
  /** The PayPal-Request-Id sent. */
  requestId?: string;
  /** The API Requests row the call was recorded as. */
  logId?: string;
  debugId?: string;
  assertions: AssertionResult[];
  error?: string;
}

export interface HeadlessResult {
  workflowId: string;
  name: string;
  runId: string;
  target: TestLabTarget;
  status: "passed" | "failed";
  startedAt: string;
  durationMs: number;
  /** What the answers are evidence of (`parityNote`). */
  parity: string;
  steps: HeadlessStep[];
  firstFailure?: FirstFailure;
}

/**
 * A finished run as the headless command reports it. Bounded and
 * payload-free by construction: request headers and bodies and response
 * bodies are left out, and every free-text field is cut at
 * `MAX_HEADLESS_TEXT`. What stays is what a CI log needs to act on a
 * failure: each step's outcome, its assertions in the words the run page
 * uses, its duration, and the ids that find the call again.
 *
 * A run PayPal Emulator itself stopped (the runner threw: `advanceAndSave` in
 * app/actions/workflow.ts) records `firstFailure` but leaves the step in
 * flight `not-run`. That step is reported failed here, with the check and
 * what was observed, so a failed run always names a failed step and a JUnit
 * reader never sees it as nothing failed and everything skipped. A
 * `firstFailure` past the last step marks nothing; the command reports
 * that run as one it could not finish.
 */
export function headlessResult(
  run: WorkflowRun,
  parity: string,
): HeadlessResult {
  const finished = Date.parse(run.finishedAt ?? run.updatedAt);
  const failure = run.firstFailure;
  const stoppedAt =
    run.status === "failed" &&
    failure &&
    !run.steps.some((record) => record.status === "failed")
      ? failure.index
      : undefined;
  const steps = run.steps.map((record, index): HeadlessStep => {
    const stopped = index === stoppedAt && failure !== undefined;
    const step: HeadlessStep = {
      number: index + 1,
      name: record.name,
      kind: record.kind,
      status: stopped ? "failed" : record.status,
      assertions: record.assertions.map((result) => ({
        label: bounded(result.label),
        passed: result.passed,
        expected: bounded(result.expected),
        observed: bounded(result.observed),
      })),
    };
    if (record.request) {
      step.method = record.request.method;
      step.path = bounded(record.request.path.split("?")[0] ?? "");
    }
    if (record.response) {
      step.httpStatus = record.response.status;
      step.durationMs = record.response.durationMs;
      if (record.response.debugId) step.debugId = record.response.debugId;
    }
    if (record.requestId) step.requestId = record.requestId;
    if (record.logId) step.logId = record.logId;
    if (stopped) {
      step.error = bounded(`${failure.check}: ${failure.observed}`);
    } else if (record.error) {
      step.error = bounded(record.error);
    }
    return step;
  });
  return {
    workflowId: run.workflowId,
    name: run.workflowName,
    runId: run.id,
    target: run.target,
    status: run.status === "passed" ? "passed" : "failed",
    startedAt: run.startedAt,
    durationMs: Math.max(0, finished - Date.parse(run.startedAt)),
    parity,
    steps,
    ...(run.firstFailure
      ? {
          firstFailure: {
            ...run.firstFailure,
            check: bounded(run.firstFailure.check),
            observed: bounded(run.firstFailure.observed),
            ...(run.firstFailure.expected === undefined
              ? {}
              : { expected: bounded(run.firstFailure.expected) }),
          },
        }
      : {}),
  };
}
