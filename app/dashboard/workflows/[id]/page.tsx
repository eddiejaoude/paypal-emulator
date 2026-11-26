import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Card } from "@/components/ui/card";
import { TargetIndicator } from "@/components/dashboard/target-indicator";
import { DefinitionEditor } from "@/components/dashboard/workflows/definition-editor";
import { RunWorkflowButton } from "@/components/dashboard/workflows/run-controls";
import { RunInCiCard } from "@/components/dashboard/workflows/run-in-ci-card";
import {
  RunView,
  StepOutline,
} from "@/components/dashboard/workflows/run-view";
import { RunStatusChip } from "@/components/dashboard/workflows/status";
import { getProxyBaseUrl, isOffline } from "@/lib/env";
import { fmtDateTimeMedium } from "@/lib/format";
import { resolveTestLabMode } from "@/lib/test-lab";
import { TRACKED_EVENT_TYPES } from "@/lib/webhook-subscriptions";
import { workflowText } from "@/lib/workflow";
import {
  headlessRefusal,
  matrixCapability,
  parityNote,
} from "@/lib/workflow-runner";
import { getRun, getWorkflow, listRuns } from "@/lib/workflow-store";

export const metadata: Metadata = { title: "Workflow" };

interface PageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * One saved workflow (#361): run it, read a run, edit the definition, and
 * see how to run it in CI (#1254).
 *
 * `?run=<id>` shows that run; without it the page shows this mode's newest.
 * A run id this environment does not hold falls back to the newest rather
 * than a 404, because runs belong to the mode they ran in and a link copied
 * before a mode switch is not a broken page.
 *
 * A definition file that exists but does not parse shows the reason and the
 * file to fix or delete by hand, with no editor: the editor and
 * saveWorkflowDefinition both start from a definition PayPal Emulator can read. A
 * missing file is a 404.
 */
export default async function WorkflowPage({
  params,
  searchParams,
}: PageProps) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const read = getWorkflow(id, { eventTypes: TRACKED_EVENT_TYPES });
  if (read.kind === "absent") notFound();
  if (read.kind === "unreadable") {
    return (
      <div className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8">
        <h1 className="text-xl font-semibold text-zinc-50">
          Workflow {id} cannot be read
        </h1>
        <p className="text-sm text-amber-300">{read.reason}</p>
        <p className="text-sm text-zinc-400">
          Edit or delete <code className="font-mono">workflows/{id}.json</code>{" "}
          in PayPal Emulator&apos;s data directory, then reload this page.
        </p>
        <Link
          href="/dashboard/workflows"
          className="text-sm text-blue-400 underline underline-offset-2 hover:text-blue-300"
        >
          Back to Workflows
        </Link>
      </div>
    );
  }
  const { workflow } = read;

  const requestedRun = Array.isArray(query.run) ? query.run[0] : query.run;
  const [runs, offline] = await Promise.all([
    listRuns(workflow.id),
    isOffline(),
  ]);
  const { target } = resolveTestLabMode({ offline });
  const shownId =
    requestedRun && runs.some((run) => run.id === requestedRun)
      ? requestedRun
      : runs[0]?.id;
  const shown = shownId ? await getRun(shownId) : undefined;

  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8">
      <div>
        <Link
          href="/dashboard/workflows"
          className="text-xs text-blue-400 underline underline-offset-2 hover:text-blue-300"
        >
          Workflows
        </Link>
        <h1 className="mt-1 text-xl font-semibold text-zinc-50">
          {workflow.name}
        </h1>
        {workflow.description && (
          <p className="mt-1 max-w-3xl text-sm text-zinc-400">
            {workflow.description}
          </p>
        )}
      </div>

      <TargetIndicator
        target={target}
        proxyUrl={getProxyBaseUrl()}
        testId="workflow-target"
      />

      <Card className="flex flex-wrap items-start gap-4">
        <RunWorkflowButton workflowId={workflow.id} />
        <p className="max-w-2xl text-xs text-zinc-400">
          A run stops at the first failed step unless that step says to
          continue, and pauses at each buyer approval until you resume it. A
          retry resends the PayPal-Request-Id of each step PayPal documents one
          for, so a retried capture returns the capture already made instead of
          charging twice. That replay answers 200, and a status assertion of 201
          accepts it.
        </p>
      </Card>

      <RunInCiCard
        workflowId={workflow.id}
        refusal={headlessRefusal(workflow)}
      />

      {shown ? (
        <RunView run={shown} parity={parityNote(shown, matrixCapability)} />
      ) : (
        <section aria-labelledby="steps-heading">
          <h2
            id="steps-heading"
            className="text-base font-semibold text-zinc-100"
          >
            Steps
          </h2>
          <p className="mt-1 mb-3 text-xs text-zinc-400">
            Not run in this mode yet.
          </p>
          <StepOutline steps={workflow.steps} />
        </section>
      )}

      {runs.length > 0 && (
        <section aria-labelledby="history-heading">
          <h2
            id="history-heading"
            className="text-base font-semibold text-zinc-100"
          >
            Runs in this mode
          </h2>
          <ul className="mt-2 flex flex-col gap-1 text-sm">
            {runs.map((run) => (
              <li key={run.id} className="flex flex-wrap items-center gap-2">
                <Link
                  href={`/dashboard/workflows/${workflow.id}?run=${run.id}`}
                  aria-current={run.id === shownId ? "true" : undefined}
                  className="font-mono text-xs text-blue-400 underline-offset-2 hover:underline aria-[current=true]:font-semibold"
                >
                  {run.id}
                </Link>
                <RunStatusChip status={run.status} />
                <time
                  dateTime={run.startedAt}
                  className="text-xs text-zinc-400"
                >
                  {fmtDateTimeMedium(run.startedAt)}
                </time>
              </li>
            ))}
          </ul>
        </section>
      )}

      <Card>
        <DefinitionEditor
          workflowId={workflow.id}
          initial={workflowText(workflow)}
        />
      </Card>
    </div>
  );
}
