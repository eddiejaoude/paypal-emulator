import { NextResponse } from "next/server";
import { TRACKED_EVENT_TYPES } from "@/lib/webhook-subscriptions";
import { listWorkflows } from "@/lib/workflow-store";
import { forbiddenTunnel } from "@/lib/request-origin";

/** A saved workflow, as the "Add to workflow" picker lists it. */
export interface WorkflowChoice {
  id: string;
  name: string;
}

/**
 * GET /api/paypal-emulator/workflows
 *
 * The saved workflows a request can be added to, as the "Add to workflow"
 * picker lists them (#361). Read when the picker opens rather than on every
 * render of API Requests and the Explorer: listing reads and validates every
 * definition file, and API Requests re-renders on each live refresh for a
 * form that is closed until a row is opened.
 *
 * Parsed with the event types PayPal Emulator tracks, the options the Workflows page
 * and addStepToWorkflow use, so the picker never offers a workflow that
 * adding to would refuse as unreadable.
 *
 * An API Route rather than a Server Action because it is a read the client
 * makes when the picker opens, the same reason as the search index.
 */
export function GET(req: Request): Response {
  const forbidden = forbiddenTunnel(req, "saved workflows list");
  if (forbidden) return forbidden;

  const { workflows } = listWorkflows({ eventTypes: TRACKED_EVENT_TYPES });
  return NextResponse.json(
    workflows.map(({ id, name }): WorkflowChoice => ({ id, name })),
  );
}
