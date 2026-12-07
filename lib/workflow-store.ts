import "server-only";

/**
 * Where saved workflows and their runs live (#361).
 *
 * Definitions are FILES, one JSON document per workflow in
 * `<data dir>/workflows/`, beside state.json and the cassettes. A workflow is
 * the developer's own artifact rather than data from a target, and the
 * acceptance criterion is that one saved workflow runs against the emulator
 * AND the sandbox; the per-environment SQLite files (lib/db.ts) would give
 * each mode its own copy, which is the opposite. A file per workflow is also
 * the declarative format itself, so what the editor shows, what an export
 * downloads and what is on disk are one document.
 *
 * Runs are ROWS, in the environment they ran against (`workflow_runs`):
 * a run's steps link to that environment's API Requests rows, and its answers
 * came from that environment's target.
 */

import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import type { Row } from "@libsql/client";
import { join } from "node:path";
import { getDb } from "@/lib/db";
import { dataDir, pathInsideDir } from "@/lib/env-flags";
import { parseEnum, parseJson } from "@/lib/row-parse";
import {
  parseWorkflowDefinition,
  workflowText,
  type ParseOptions,
  type StoredWorkflow,
  type WorkflowDefinition,
} from "@/lib/workflow";
import {
  settleStaleRun,
  type RunStatus,
  type WorkflowRun,
} from "@/lib/workflow-runner";

/**
 * How many workflows the directory may hold. Far past a developer's own
 * collection, and it bounds the one read that lists them all.
 */
export const MAX_WORKFLOWS = 200;

/** Runs kept per workflow per environment, newest first. */
export const MAX_RUNS_PER_WORKFLOW = 20;

/** `wf-` plus twelve hex digits, the only file names this store reads. */
const WORKFLOW_ID = /^wf-[0-9a-f]{12}$/;

/** Where the definitions live. Resolved per use, never at load (#285). */
export function workflowDir(): string {
  return join(dataDir(), "workflows");
}

/** A workflow id this store could have minted, so a path is never trusted. */
export function isWorkflowId(id: string): boolean {
  return WORKFLOW_ID.test(id);
}

export function newWorkflowId(): string {
  return `wf-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/** A file in the directory that is not a workflow this build can read. */
export interface UnreadableWorkflow {
  id: string;
  reason: string;
}

export interface WorkflowListing {
  workflows: StoredWorkflow[];
  unreadable: UnreadableWorkflow[];
}

type ReadResult =
  | { kind: "workflow"; workflow: StoredWorkflow }
  | { kind: "absent" }
  | { kind: "unreadable"; reason: string };

function errorCode(err: unknown): string | null {
  return err instanceof Error && "code" in err && typeof err.code === "string"
    ? err.code
    : null;
}

/**
 * The one read of a definition file. It checks the id itself rather than
 * trusting its callers to have (#1483): an id this store could not have
 * minted names no workflow, and `pathInsideDir` refuses anything that would
 * resolve outside the directory even so.
 */
function readWorkflowFile(id: string, options: ParseOptions): ReadResult {
  if (!isWorkflowId(id)) return { kind: "absent" };
  const file = pathInsideDir(workflowDir(), `${id}.json`);
  let source: string;
  try {
    source = readFileSync(file, "utf8");
  } catch (err) {
    if (errorCode(err) === "ENOENT") return { kind: "absent" };
    return {
      kind: "unreadable",
      reason: `PayPal Emulator could not read the file (${errorCode(err) ?? "unknown error"}).`,
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(source) as unknown;
  } catch {
    return {
      kind: "unreadable",
      reason: "The file is not valid JSON. Fix or delete it.",
    };
  }
  const parsed = parseWorkflowDefinition(raw, options);
  if (!parsed.ok) {
    return {
      kind: "unreadable",
      reason: `The file is not a valid workflow: ${parsed.errors[0] ?? "unknown problem"}`,
    };
  }
  const stamps = raw as { createdAt?: unknown; updatedAt?: unknown };
  const createdAt =
    typeof stamps.createdAt === "string" ? stamps.createdAt : "";
  const updatedAt =
    typeof stamps.updatedAt === "string" ? stamps.updatedAt : createdAt;
  return {
    kind: "workflow",
    workflow: { ...parsed.workflow, id, createdAt, updatedAt },
  };
}

/** The ids on disk, from file names this store writes and nothing else. */
function workflowIds(): string[] {
  let names: string[];
  try {
    names = readdirSync(workflowDir());
  } catch (err) {
    if (errorCode(err) === "ENOENT") return [];
    throw new Error(`PayPal Emulator could not list ${workflowDir()}.`, {
      cause: err,
    });
  }
  return names
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length))
    .filter(isWorkflowId);
}

/** Every workflow, newest edit first, and the files that could not be read. */
export function listWorkflows(options: ParseOptions = {}): WorkflowListing {
  const workflows: StoredWorkflow[] = [];
  const unreadable: UnreadableWorkflow[] = [];
  for (const id of workflowIds().slice(0, MAX_WORKFLOWS)) {
    const read = readWorkflowFile(id, options);
    if (read.kind === "workflow") workflows.push(read.workflow);
    else if (read.kind === "unreadable") {
      unreadable.push({ id, reason: read.reason });
    }
  }
  workflows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { workflows, unreadable };
}

export type GetWorkflowResult =
  | { kind: "workflow"; workflow: StoredWorkflow }
  | { kind: "absent" }
  | { kind: "unreadable"; reason: string };

export function getWorkflow(
  id: string,
  options: ParseOptions = {},
): GetWorkflowResult {
  return readWorkflowFile(id, options);
}

/**
 * Write one workflow. Atomic, the same way lib/cassette-store.ts writes a
 * cassette: a fresh temporary file renamed over the target, so a crash
 * mid-write leaves the old definition rather than a fragment.
 */
export function writeWorkflow(workflow: StoredWorkflow): void {
  if (!isWorkflowId(workflow.id)) {
    throw new Error(`${workflow.id} is not a workflow id this store writes.`);
  }
  const dir = workflowDir();
  mkdirSync(dir, { recursive: true });
  const target = pathInsideDir(dir, `${workflow.id}.json`);
  const tmp = pathInsideDir(
    dir,
    `${workflow.id}.json.${process.pid}.${randomUUID().slice(0, 8)}.tmp`,
  );
  const definition = JSON.parse(workflowText(workflow)) as WorkflowDefinition;
  const file = {
    ...definition,
    id: workflow.id,
    createdAt: workflow.createdAt,
    updatedAt: workflow.updatedAt,
  };
  try {
    writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`);
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw new Error(`PayPal Emulator could not write workflow ${target}.`, {
      cause: err,
    });
  }
}

/** How many workflow files there are, for the cap. */
export function countWorkflows(): number {
  return workflowIds().length;
}

/**
 * Delete one workflow's file and this environment's runs of it. Runs in the
 * OTHER environment's file stay until that environment is reset: no mode can
 * open a workflow that no longer exists, so they are unreachable rather than
 * wrong.
 */
export async function deleteWorkflow(id: string): Promise<boolean> {
  if (!isWorkflowId(id)) return false;
  const target = pathInsideDir(workflowDir(), `${id}.json`);
  try {
    rmSync(target);
  } catch (err) {
    if (errorCode(err) === "ENOENT") return false;
    throw new Error(`PayPal Emulator could not delete workflow ${target}.`, {
      cause: err,
    });
  }
  const db = await getDb();
  await db.execute({
    sql: `DELETE FROM workflow_runs WHERE workflow_id = ?`,
    args: [id],
  });
  return true;
}

// ─── Runs ────────────────────────────────────────────────────────────────────

/** A run in a list: the columns, and the JSON only of a run still running. */
export interface RunSummary {
  id: string;
  workflowId: string;
  status: RunStatus;
  startedAt: string;
  updatedAt: string;
}

const RUN_STATUSES: readonly RunStatus[] = [
  "running",
  "paused",
  "passed",
  "failed",
];

/**
 * The columns a list reads, as a summary. A row stored as running carries
 * its `run` JSON (the queries select it for those rows only) and is read
 * through settleStaleRun, the rule getRun applies, so a run left running by
 * a PayPal Emulator that stopped reads the same in a list as it does opened: failed
 * on the step in flight, or passed when every step's outcome was saved and
 * only the run's own was not.
 */
function rowToSummary(row: Row): RunSummary {
  const status = parseEnum(row.status, RUN_STATUSES, "failed");
  const running =
    status === "running" ? parseJson<WorkflowRun | null>(row.run, null) : null;
  return {
    id: String(row.id),
    workflowId: String(row.workflow_id),
    status: running ? settleStaleRun(running, Date.now()).status : status,
    startedAt: String(row.started_at),
    updatedAt: String(row.updated_at),
  };
}

/**
 * Insert or replace a run, and trim the workflow's history to the newest
 * `MAX_RUNS_PER_WORKFLOW`. One batch, so the trim never sees half a write.
 */
export async function saveRun(run: WorkflowRun): Promise<void> {
  const db = await getDb();
  await db.batch(
    [
      {
        sql: `INSERT INTO workflow_runs (id, workflow_id, status, started_at, updated_at, run)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                status = excluded.status,
                updated_at = excluded.updated_at,
                run = excluded.run`,
        args: [
          run.id,
          run.workflowId,
          run.status,
          run.startedAt,
          run.updatedAt,
          JSON.stringify(run),
        ],
      },
      {
        sql: `DELETE FROM workflow_runs
               WHERE workflow_id = ?
                 AND id NOT IN (
                   SELECT id FROM workflow_runs
                    WHERE workflow_id = ?
                    ORDER BY started_at DESC, id DESC
                    LIMIT ?
                 )`,
        args: [run.workflowId, run.workflowId, MAX_RUNS_PER_WORKFLOW],
      },
    ],
    "write",
  );
}

/**
 * One run, whole, or undefined when this environment has no such run. Read
 * through settleStaleRun, so a run nothing is advancing never reads as
 * running.
 */
export async function getRun(id: string): Promise<WorkflowRun | undefined> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT run FROM workflow_runs WHERE id = ? LIMIT 1`,
    args: [id],
  });
  const row = result.rows[0];
  if (!row) return undefined;
  const run = parseJson<WorkflowRun | null>(row.run, null);
  return run ? settleStaleRun(run, Date.now()) : undefined;
}

/** A workflow's runs in this environment, newest first, columns only. */
export async function listRuns(
  workflowId: string,
  limit = MAX_RUNS_PER_WORKFLOW,
): Promise<RunSummary[]> {
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT id, workflow_id, status, started_at, updated_at,
                 CASE WHEN status = 'running' THEN run END AS run
            FROM workflow_runs
           WHERE workflow_id = ?
           ORDER BY started_at DESC, id DESC
           LIMIT ?`,
    args: [workflowId, limit],
  });
  return result.rows.map(rowToSummary);
}

/**
 * The newest run of each of these workflows in this environment, for the
 * list page. One query over `idx_wr_workflow` rather than one per row.
 */
export async function latestRuns(
  workflowIds: readonly string[],
): Promise<Record<string, RunSummary>> {
  if (workflowIds.length === 0) return {};
  const db = await getDb();
  const placeholders = workflowIds.map(() => "?").join(", ");
  const result = await db.execute({
    sql: `SELECT id, workflow_id, status, started_at, updated_at, run FROM (
            SELECT id, workflow_id, status, started_at, updated_at,
                   CASE WHEN status = 'running' THEN run END AS run,
                   ROW_NUMBER() OVER (
                     PARTITION BY workflow_id
                     ORDER BY started_at DESC, id DESC
                   ) AS position
              FROM workflow_runs
             WHERE workflow_id IN (${placeholders})
          ) WHERE position = 1`,
    args: [...workflowIds],
  });
  const out: Record<string, RunSummary> = {};
  for (const row of result.rows) {
    const summary = rowToSummary(row);
    out[summary.workflowId] = summary;
  }
  return out;
}
