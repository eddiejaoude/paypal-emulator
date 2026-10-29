/**
 * POST /api/paypal-emulator/workflows/run   { workflowId }
 *
 * Runs one saved workflow to its end and answers its headless result
 * (#352). The `npm run workflows:run` command (scripts/workflows-run.mjs) is
 * a thin client to this route, the way the catalog CLI is to
 * /api/catalog/[action], so a headless run takes the exact path the Run
 * button takes: the `runWorkflow` Server Action, PayPal Emulator's recording proxy,
 * the run store. One runner, one set of assertion results.
 *
 * A workflow with a buyer approval step is refused before anything is sent:
 * nobody is there to approve, and a run that paused would read as neither a
 * pass nor a failure.
 *
 * The local-control gate first (loopback or trusted Host, loopback-or-absent Origin),
 * as on the catalog and MCP endpoints: a run drives outbound calls with the
 * developer's credentials attached.
 */

import { NextResponse } from "next/server";
import { runWorkflow } from "@/app/actions/workflow";
import { forbiddenLocalControl } from "@/lib/request-origin";
import { TRACKED_EVENT_TYPES } from "@/lib/webhook-subscriptions";
import {
  headlessRefusal,
  headlessResult,
  matrixCapability,
  parityNote,
} from "@/lib/workflow-runner";
import { getRun, getWorkflow, isWorkflowId } from "@/lib/workflow-store";

export const runtime = "nodejs";

const SURFACE = "workflow run endpoint";

function errorBody(name: string, message: string, status: number) {
  return NextResponse.json({ name, message }, { status });
}

export async function POST(req: Request): Promise<Response> {
  const forbidden = forbiddenLocalControl(req, SURFACE);
  if (forbidden) return forbidden;

  let body: unknown;
  try {
    body = (await req.json()) as unknown;
  } catch {
    return errorBody(
      "PAYPAL_EMULATOR_BAD_REQUEST",
      'Send a JSON body naming the workflow to run: {"workflowId": "wf-…"}.',
      400,
    );
  }
  const workflowId =
    typeof body === "object" && body !== null && "workflowId" in body
      ? body.workflowId
      : undefined;
  if (typeof workflowId !== "string" || !isWorkflowId(workflowId)) {
    return errorBody(
      "PAYPAL_EMULATOR_BAD_REQUEST",
      "workflowId must be a saved workflow id: wf- and twelve hex digits.",
      400,
    );
  }

  // Parsed with the event types PayPal Emulator tracks, as runWorkflow reads it, so
  // this check and the run judge the same definition.
  const read = getWorkflow(workflowId, { eventTypes: TRACKED_EVENT_TYPES });
  if (read.kind !== "workflow") {
    return errorBody(
      "PAYPAL_EMULATOR_WORKFLOW_NOT_FOUND",
      read.kind === "absent"
        ? `No saved workflow has the id ${workflowId}.`
        : read.reason,
      404,
    );
  }
  const refusal = headlessRefusal(read.workflow);
  if (refusal) {
    return errorBody("PAYPAL_EMULATOR_WORKFLOW_NOT_HEADLESS", refusal, 422);
  }

  const started = await runWorkflow(workflowId);
  if (!started.success || !started.runId) {
    return errorBody(
      "PAYPAL_EMULATOR_WORKFLOW_NOT_RUN",
      started.error ?? "PayPal Emulator did not start the run.",
      409,
    );
  }
  const run = await getRun(started.runId);
  if (!run) {
    return errorBody(
      "PAYPAL_EMULATOR_WORKFLOW_NOT_RUN",
      `Run ${started.runId} finished but is not recorded, so there is no result to report.`,
      500,
    );
  }
  return NextResponse.json(
    headlessResult(run, parityNote(run, matrixCapability)),
  );
}
