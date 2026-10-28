"use server";

/**
 * Saved API workflows (#361): create, edit, delete, add a recorded or
 * Explorer request as a step, and run, resume or retry a run.
 *
 * Every step is sent through PayPal Emulator's own recording proxy on loopback, the
 * way the replay and the Explorer send (app/actions/requests.ts,
 * app/actions/explorer.ts): the proxy holds the header allow-list and the
 * redaction, it forwards only to the emulator or the PayPal sandbox, and it
 * records each call, so a run's steps are rows on API Requests beside the
 * developer's own traffic and each step links to exactly its row.
 *
 * Gated with `assertLocalRequest`, first, in every action: these write files
 * in the data directory and drive outbound calls with the developer's
 * credentials attached, so a tunnelled or cross-origin invocation is refused
 * before anything else runs.
 *
 * In the sandbox snapshot (#292) the actions that write the database or call
 * PayPal (run, resume, retry, delete, which drops this environment's runs)
 * refuse next, before any argument is read. Creating, editing and adding a
 * step write only the workflow's file outside the database, so a developer
 * can still author a workflow there and run it once back online.
 */

import { headers } from "next/headers";
import {
  assertLocalRequest,
  fail,
  failMint,
  failProxyUnreachable,
  thrownMessage,
  LOOPBACK_TIMEOUT_MS,
  refreshDashboard,
  refuseInSnapshot,
  type ActionResult,
} from "@/app/actions/result";
import { getApiLogById } from "@/lib/api-log-store";
import { getApprovalReturnUrls, isOffline } from "@/lib/env";
import { catalogOperation, documentsRequestId } from "@/lib/explorer/catalog";
import {
  buildExplorerRequest,
  newRequestId,
  type ExplorerDraft,
} from "@/lib/explorer/request";
import { nowIso } from "@/lib/now";
import { getPayPalToken } from "@/lib/paypal-api";
import { paypalEmulatorOriginHeader } from "@/lib/proxy-headers";
import { MASK } from "@/lib/redact";
import { isReplayableMethod, normaliseReplayPath } from "@/lib/replay";
import { sleep } from "@/lib/sleep";
import { MOCK_REQUEST_ID_PREFIX } from "@/lib/sample-ids";
import { resolveTestLabMode } from "@/lib/test-lab";
import { getEventsForResources } from "@/lib/webhook-store";
import { TRACKED_EVENT_TYPES } from "@/lib/webhook-subscriptions";
import {
  checkoutExampleWorkflow,
  MAX_STEPS,
  MAX_WORKFLOW_NAME,
  parseWorkflowDefinition,
  parseWorkflowText,
  REQUEST_ID_HEADER,
  stepPathProblem,
  WORKFLOW_FORMAT,
  WORKFLOW_HEADERS,
  WORKFLOW_VERSION,
  type JsonValue,
  type RequestStep,
  type StoredWorkflow,
  type WorkflowDefinition,
} from "@/lib/workflow";
import {
  advanceRun,
  beginAdvance,
  createRun,
  matrixCapability,
  resumeRun,
  retryRun,
  type RunnerPorts,
  type TransitionResult,
  type WorkflowRun,
} from "@/lib/workflow-runner";
import {
  countWorkflows,
  deleteWorkflow as removeWorkflow,
  getRun,
  getWorkflow,
  isWorkflowId,
  MAX_WORKFLOWS,
  newWorkflowId,
  saveRun,
  writeWorkflow,
  type GetWorkflowResult,
} from "@/lib/workflow-store";

const SURFACE = "workflow runner";

/** `wr-` plus twelve hex digits: the run ids `runWorkflow` mints. */
const RUN_ID = /^wr-[0-9a-f]{12}$/;

/**
 * The row ids PayPal Emulator writes: `req-<ms>-<base36>` (the proxy's `record`), and
 * `MOCK-REQ-<n>` for the offline sample session (lib/sample-requests.ts),
 * which is what API Requests shows a developer first.
 */
const LOG_ID = new RegExp(
  `^(?:req-[0-9]{1,16}-[0-9a-z]{1,12}|${MOCK_REQUEST_ID_PREFIX}[0-9]{1,6})$`,
);

const PARSE_OPTIONS = { eventTypes: TRACKED_EVENT_TYPES };

const NO_WORKFLOW =
  "That workflow no longer exists. Reload the Workflows page to see the " +
  "current list.";

const NO_RUN =
  "That run is not recorded in this environment. Runs belong to the mode " +
  "they ran in: switch back to it, or start a new run.";

export type WorkflowActionResult = ActionResult<{
  workflowId?: string;
  /** Every problem with a definition, so one save names all of them. */
  errors?: string[];
}>;

/** The workflow a result names, or the refusal for a missing or broken one. */
function readable(
  id: unknown,
):
  | { ok: true; workflow: StoredWorkflow }
  | { ok: false; error: { success: false; error: string } } {
  if (typeof id !== "string" || !isWorkflowId(id)) {
    return { ok: false, error: fail(NO_WORKFLOW) };
  }
  const read: GetWorkflowResult = getWorkflow(id, PARSE_OPTIONS);
  if (read.kind === "workflow") return { ok: true, workflow: read.workflow };
  return {
    ok: false,
    error: fail(read.kind === "absent" ? NO_WORKFLOW : read.reason),
  };
}

function refresh(workflowId?: string): void {
  refreshDashboard({
    paths: [
      "/dashboard/workflows",
      ...(workflowId ? [`/dashboard/workflows/${workflowId}`] : []),
    ],
  });
}

/** Save a new workflow, refusing past the store's cap. */
function saveNew(definition: WorkflowDefinition): WorkflowActionResult {
  if (countWorkflows() >= MAX_WORKFLOWS) {
    return fail(
      `PayPal Emulator keeps at most ${MAX_WORKFLOWS} workflows. Delete one you no ` +
        "longer need, then try again.",
    );
  }
  const now = nowIso();
  const workflow: StoredWorkflow = {
    ...definition,
    id: newWorkflowId(),
    createdAt: now,
    updatedAt: now,
  };
  writeWorkflow(workflow);
  refresh(workflow.id);
  return { success: true, workflowId: workflow.id };
}

/**
 * Create a workflow: an empty one to fill in, the checkout example, or one
 * imported from a definition another PayPal Emulator exported.
 */
export async function createWorkflow(
  input:
    | { kind: "blank"; name: string }
    | { kind: "example" }
    | { kind: "import"; definition: string },
): Promise<WorkflowActionResult> {
  await assertLocalRequest(SURFACE);

  if (input.kind === "example") return saveNew(checkoutExampleWorkflow());

  if (input.kind === "import") {
    if (typeof input.definition !== "string") {
      return fail("Paste a workflow definition to import.");
    }
    const parsed = parseWorkflowText(input.definition, PARSE_OPTIONS);
    if (!parsed.ok) {
      return {
        success: false,
        error: "The definition was not imported: correct it and try again.",
        errors: parsed.errors,
      };
    }
    return saveNew(parsed.workflow);
  }

  if (input.kind !== "blank") return fail("Choose how to create the workflow.");
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name === "" || name.length > MAX_WORKFLOW_NAME) {
    return fail(
      `Name the workflow in 1 to ${MAX_WORKFLOW_NAME} characters, then ` +
        "create it.",
    );
  }
  return saveNew({
    format: WORKFLOW_FORMAT,
    version: WORKFLOW_VERSION,
    name,
    steps: [],
  });
}

/** Replace a workflow's definition with the editor's text. */
export async function saveWorkflowDefinition(input: {
  workflowId: string;
  definition: string;
}): Promise<WorkflowActionResult> {
  await assertLocalRequest(SURFACE);
  const current = readable(input.workflowId);
  if (!current.ok) return current.error;
  if (typeof input.definition !== "string") {
    return fail("Type a workflow definition to save.");
  }
  const parsed = parseWorkflowText(input.definition, PARSE_OPTIONS);
  if (!parsed.ok) {
    return {
      success: false,
      error: "The definition was not saved: correct it and save again.",
      errors: parsed.errors,
    };
  }
  writeWorkflow({
    ...parsed.workflow,
    id: current.workflow.id,
    createdAt: current.workflow.createdAt,
    updatedAt: nowIso(),
  });
  refresh(current.workflow.id);
  return { success: true, workflowId: current.workflow.id };
}

export async function deleteWorkflow(
  workflowId: string,
): Promise<WorkflowActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Deleting a workflow");
  if (frozen) return frozen;
  if (typeof workflowId !== "string" || !isWorkflowId(workflowId)) {
    return fail(NO_WORKFLOW);
  }
  const removed = await removeWorkflow(workflowId);
  if (!removed) return fail(NO_WORKFLOW);
  refresh();
  return { success: true };
}

// ─── Adding a step ───────────────────────────────────────────────────────────

export type AddStepResult = ActionResult<{
  workflowId?: string;
  /** The new step's position, from 1. */
  stepNumber?: number;
  /** True when the saved body holds values the log had masked. */
  masked?: boolean;
}>;

/**
 * The headers a step keeps from a request it was made from. The allow-list,
 * minus the idempotency key: a key saved into the definition would be sent by
 * every future run, and PayPal answers a repeated key with the FIRST run's
 * result. The runner mints one per run instead.
 */
function stepHeaders(source: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    const canonical = WORKFLOW_HEADERS.find(
      (allowed) => allowed.toLowerCase() === name.toLowerCase(),
    );
    if (!canonical || canonical === REQUEST_ID_HEADER) continue;
    if (value.trim() === "" || value.includes(MASK)) continue;
    out[canonical] = value.trim();
  }
  return out;
}

type StepSource =
  | { ok: true; step: RequestStep; masked: boolean }
  | { ok: false; error: string };

/** The body as JSON, undefined when there is none, null when it is not JSON. */
function parseBody(text: string): JsonValue | undefined | null {
  if (text.trim() === "") return undefined;
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    // A body that is not JSON (form data, a truncated recording) cannot be
    // written into the JSON definition; each caller says so in its words.
    return null;
  }
}

async function stepFromRecorded(logId: unknown): Promise<StepSource> {
  if (typeof logId !== "string" || !LOG_ID.test(logId)) {
    return {
      ok: false,
      error: "That recorded request id is not one PayPal Emulator writes.",
    };
  }
  const entry = await getApiLogById(logId);
  if (!entry) {
    return {
      ok: false,
      error:
        "That request is no longer recorded: the log keeps the newest 500 " +
        "calls. Send it again, then add the new row.",
    };
  }
  const method = entry.method.toUpperCase();
  const path = normaliseReplayPath(entry.path);
  if (!isReplayableMethod(method) || path === null) {
    return {
      ok: false,
      error: `${entry.method} ${entry.path} cannot be a workflow step.`,
    };
  }
  const pathProblem = stepPathProblem(path);
  if (pathProblem) return { ok: false, error: pathProblem };
  const body = method === "GET" ? undefined : parseBody(entry.requestBody);
  if (body === null) {
    return {
      ok: false,
      error:
        "Only a request with a JSON body, or none, can become a workflow " +
        "step, and this one's recorded body is not JSON (or was truncated " +
        "when it was recorded).",
    };
  }
  return {
    ok: true,
    masked: entry.requestBody.includes(MASK),
    step: {
      kind: "request",
      name: `${method} ${path.split("?")[0]}`,
      method,
      path,
      headers: stepHeaders(entry.requestHeaders),
      ...(body === undefined ? {} : { body }),
      extract: [],
      // What it answered when it was recorded: the obvious first assertion,
      // and one the developer edits rather than has to remember to write.
      assert:
        entry.status >= 100 && entry.status <= 599
          ? [{ kind: "status", equals: entry.status }]
          : [],
      continueOnFailure: false,
    },
  };
}

function stepFromDraft(draft: unknown): StepSource {
  if (
    typeof draft !== "object" ||
    draft === null ||
    typeof (draft as ExplorerDraft).operationId !== "string"
  ) {
    return { ok: false, error: "Choose an operation in the Explorer first." };
  }
  const explorerDraft = draft as ExplorerDraft;
  const operation = catalogOperation(explorerDraft.operationId);
  if (!operation) {
    return {
      ok: false,
      error: `${explorerDraft.operationId.slice(0, 200)} is not in the pinned catalog.`,
    };
  }
  if (operation.requestBody?.kind === "unsupported") {
    return {
      ok: false,
      error:
        `${operation.id} takes a ${operation.requestBody.mediaTypes.join(" or ")} ` +
        "body, and a workflow step sends JSON only.",
    };
  }
  const built = buildExplorerRequest(operation, {
    operationId: explorerDraft.operationId,
    pathParams: explorerDraft.pathParams ?? {},
    queryParams: explorerDraft.queryParams ?? {},
    headers: explorerDraft.headers ?? {},
    ...(typeof explorerDraft.body === "string"
      ? { body: explorerDraft.body }
      : {}),
  });
  if (!built.ok) return { ok: false, error: built.error };
  const body =
    built.request.body === undefined
      ? undefined
      : parseBody(built.request.body);
  if (body === null) {
    return {
      ok: false,
      error:
        "The request body is not valid JSON. Correct it, then add the step.",
    };
  }
  return {
    ok: true,
    masked: false,
    step: {
      kind: "request",
      name: operation.summary.slice(0, 120) || operation.id,
      method: operation.method,
      path: built.request.path,
      headers: stepHeaders(built.request.headers),
      ...(body === undefined ? {} : { body }),
      extract: [],
      assert: [],
      continueOnFailure: false,
    },
  };
}

/**
 * Append a recorded request (a row on API Requests) or an Explorer draft to a
 * workflow as its next step, or start a new workflow with it. The step is
 * saved as sent, with concrete ids: turning `ORD-…` into `{{order_id}}` is
 * the edit that makes it reusable, and the definition editor is where it is
 * made.
 */
export async function addStepToWorkflow(input: {
  source:
    | { kind: "recorded"; logId: string }
    | { kind: "explorer"; draft: ExplorerDraft };
  target: { workflowId: string } | { newName: string };
}): Promise<AddStepResult> {
  await assertLocalRequest(SURFACE);

  const source =
    input.source?.kind === "recorded"
      ? await stepFromRecorded(input.source.logId)
      : input.source?.kind === "explorer"
        ? stepFromDraft(input.source.draft)
        : ({ ok: false, error: "Choose a request to add." } as const);
  if (!source.ok) return fail(source.error);

  let definition: WorkflowDefinition;
  let existing: StoredWorkflow | null = null;
  if (input.target && "workflowId" in input.target) {
    const current = readable(input.target.workflowId);
    if (!current.ok) return current.error;
    existing = current.workflow;
    if (existing.steps.length >= MAX_STEPS) {
      return fail(
        `${existing.name} already has ${MAX_STEPS} steps, the most a ` +
          "workflow holds. Start a new workflow for this request.",
      );
    }
    definition = { ...existing, steps: [...existing.steps, source.step] };
  } else {
    const name =
      input.target && typeof input.target.newName === "string"
        ? input.target.newName.trim()
        : "";
    if (name === "" || name.length > MAX_WORKFLOW_NAME) {
      return fail(
        `Name the new workflow in 1 to ${MAX_WORKFLOW_NAME} characters.`,
      );
    }
    definition = {
      format: WORKFLOW_FORMAT,
      version: WORKFLOW_VERSION,
      name,
      steps: [source.step],
    };
  }

  // Through the same parse a hand-written definition takes, so a step made
  // from a request can never be a step the editor would have refused.
  const parsed = parseWorkflowDefinition(
    JSON.parse(JSON.stringify(definition)) as unknown,
    PARSE_OPTIONS,
  );
  if (!parsed.ok) {
    return fail(
      `The request could not be added as a step: ${parsed.errors[0] ?? "it is not a valid step"}`,
    );
  }

  let workflowId: string;
  if (existing) {
    writeWorkflow({
      ...parsed.workflow,
      id: existing.id,
      createdAt: existing.createdAt,
      updatedAt: nowIso(),
    });
    workflowId = existing.id;
    refresh(workflowId);
  } else {
    const saved = saveNew(parsed.workflow);
    if (!saved.success || !saved.workflowId) return saved;
    workflowId = saved.workflowId;
  }
  return {
    success: true,
    workflowId,
    stepNumber: parsed.workflow.steps.length,
    masked: source.masked,
  };
}

// ─── Running ─────────────────────────────────────────────────────────────────

export type RunActionResult = ActionResult<{ runId?: string }>;

/**
 * The runner's ports, wired to this PayPal Emulator. The bearer token is minted once
 * here, the way the replay and the Explorer mint theirs, and never enters
 * the run record: it is added to each outgoing request and nowhere else.
 */
async function paypalEmulatorPorts(): Promise<RunnerPorts> {
  const token = await getPayPalToken();
  // Loopback, and validated as such by assertLocalRequest: the proxy of this
  // PayPal Emulator, whatever port it runs on.
  const host = (await headers()).get("host");
  return {
    async send(request) {
      const startedAt = Date.now();
      try {
        const res = await fetch(`http://${host}/api/paypal${request.path}`, {
          method: request.method,
          // A workflow run is PayPal Emulator's call, never the developer's app's, so
          // it stays out of "your app" on Health and the Overview (#1052).
          headers: {
            ...request.headers,
            authorization: `Bearer ${token}`,
            ...paypalEmulatorOriginHeader("workflow"),
          },
          ...(request.body === undefined ? {} : { body: request.body }),
          cache: "no-store",
          signal: AbortSignal.timeout(LOOPBACK_TIMEOUT_MS),
        });
        const body = await res.text();
        const responseHeaders: Record<string, string> = {};
        res.headers.forEach((value, name) => {
          responseHeaders[name.toLowerCase()] = value;
        });
        return {
          ok: true,
          status: res.status,
          headers: responseHeaders,
          body,
          durationMs: Date.now() - startedAt,
        };
      } catch (err) {
        return { ok: false, error: failProxyUnreachable(host, err).error };
      }
    },
    async findWebhook(eventType, resourceId) {
      const events = await getEventsForResources([resourceId], 50);
      // Oldest first, so the last match is the newest delivery.
      const hit = events.filter((event) => event.type === eventType).at(-1);
      if (!hit) return null;
      return {
        id: hit.id,
        type: hit.type,
        forwarded: hit.forwarded,
        attempts: hit.attempts.length,
        lastStatus: hit.attempts.at(-1)?.status ?? null,
      };
    },
    sleep,
    now: () => Date.now(),
    nowIso,
    newRequestId,
    supportsRequestId: documentsRequestId,
    capability: matrixCapability,
    save: saveRun,
  };
}

/**
 * Advance a run and store it. A throw from the runner (a store that could not
 * answer mid-run) is recorded ON the run as its failure. The runner saves
 * through its `save` port before each call goes out and after each step, but
 * a PayPal Emulator that stops mid-advance cannot record an outcome, so the run is
 * saved with the instant past which that advance cannot still be going, and
 * a read after it settles the run as failed on the step in flight
 * (settleStaleRun) rather than leaving it running forever.
 */
async function advanceAndSave(
  run: WorkflowRun,
  ports: RunnerPorts,
): Promise<RunActionResult> {
  beginAdvance(run, Date.now(), LOOPBACK_TIMEOUT_MS);
  await saveRun(run);
  try {
    await advanceRun(run, ports);
  } catch (err) {
    const message = thrownMessage(SURFACE, err);
    console.error(`[paypal-emulator] workflow run ${run.id} stopped.`, err);
    run.status = "failed";
    run.firstFailure ??= {
      index: run.nextStep,
      stepName:
        run.definition.steps[run.nextStep]?.name ?? `Step ${run.nextStep + 1}`,
      check: "PayPal Emulator",
      observed: message,
    };
    run.updatedAt = nowIso();
    run.finishedAt = run.updatedAt;
    delete run.staleAfter;
  }
  await saveRun(run);
  refreshDashboard({
    paths: [
      "/dashboard/workflows",
      `/dashboard/workflows/${run.workflowId}`,
      "/dashboard/requests",
    ],
  });
  return { success: true, runId: run.id };
}

/** Start a new run of a saved workflow against the current mode's target. */
export async function runWorkflow(
  workflowId: string,
): Promise<RunActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Running a workflow");
  if (frozen) return frozen;
  const current = readable(workflowId);
  if (!current.ok) return current.error;
  const { workflow } = current;
  if (workflow.steps.length === 0) {
    return fail(
      "This workflow has no steps yet. Add one from API Requests or the API " +
        "Explorer, or write one in the definition, then run it.",
    );
  }

  let ports: RunnerPorts;
  try {
    ports = await paypalEmulatorPorts();
  } catch (err) {
    return await failMint("the workflow run", err);
  }

  const { returnUrl, cancelUrl } = getApprovalReturnUrls();
  const run = createRun({
    id: `wr-${newWorkflowId().slice(3)}`,
    workflowId: workflow.id,
    definition: {
      format: workflow.format,
      version: workflow.version,
      name: workflow.name,
      ...(workflow.description === undefined
        ? {}
        : { description: workflow.description }),
      steps: workflow.steps,
    },
    target: resolveTestLabMode({ offline: await isOffline() }).target,
    startedAt: nowIso(),
    builtIns: { returnUrl, cancelUrl },
  });
  return advanceAndSave(run, ports);
}

async function transition(
  runId: string,
  what: string,
  step: (run: WorkflowRun, now: string) => TransitionResult,
): Promise<RunActionResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot(what);
  if (frozen) return frozen;
  if (typeof runId !== "string" || !RUN_ID.test(runId)) return fail(NO_RUN);
  const stored = await getRun(runId);
  if (!stored) return fail(NO_RUN);
  const target = resolveTestLabMode({ offline: await isOffline() }).target;
  if (stored.target !== target) return fail(NO_RUN);

  const next = step(stored, nowIso());
  if (!next.ok) return fail(next.error);

  let ports: RunnerPorts;
  try {
    ports = await paypalEmulatorPorts();
  } catch (err) {
    return await failMint("the workflow run", err);
  }
  return advanceAndSave(next.run, ports);
}

/** Continue a run paused at a buyer approval. */
export async function resumeWorkflowRun(
  runId: string,
): Promise<RunActionResult> {
  return transition(runId, "Resuming a workflow run", resumeRun);
}

/**
 * Retry a failed run from its first failure, in the same run: the variables
 * and every idempotency key already minted are kept.
 */
export async function retryWorkflowRun(
  runId: string,
): Promise<RunActionResult> {
  return transition(runId, "Retrying a workflow run", retryRun);
}
