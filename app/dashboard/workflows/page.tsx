import type { Metadata } from "next";
import Link from "next/link";
import { navLabel } from "@/components/layout/nav-items";
import { Card } from "@/components/ui/card";
import { TargetIndicator } from "@/components/dashboard/target-indicator";
import { CreateWorkflow } from "@/components/dashboard/workflows/create-workflow";
import { RunStatusChip } from "@/components/dashboard/workflows/status";
import { getProxyBaseUrl, isOffline } from "@/lib/env";
import { fmtDateTimeMedium } from "@/lib/format";
import { resolveTestLabMode } from "@/lib/test-lab";
import { TRACKED_EVENT_TYPES } from "@/lib/webhook-subscriptions";
import { latestRuns, listWorkflows } from "@/lib/workflow-store";

export const metadata: Metadata = { title: navLabel("workflows") };

/**
 * Workflows (#361): the developer's own saved PayPal sequences, next to the
 * fixed Journeys PayPal Emulator ships.
 *
 * The list is every definition on disk, which every mode shares, beside the
 * newest run of each in THIS mode: a run belongs to the environment it ran
 * against, so switching mode switches which runs are shown and never which
 * workflows exist.
 */
export default async function WorkflowsPage() {
  const { workflows, unreadable } = listWorkflows({
    eventTypes: TRACKED_EVENT_TYPES,
  });
  const [latest, offline] = await Promise.all([
    latestRuns(workflows.map((workflow) => workflow.id)),
    isOffline(),
  ]);
  const { target } = resolveTestLabMode({ offline });

  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8">
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Workflows</h1>
        <p className="mt-1 max-w-3xl text-sm text-zinc-400">
          Save a PayPal lifecycle once and run it again: ordered requests,
          values carried from one answer into the next request, assertions on
          every answer, and a pause for buyer approval. Every step goes through
          PayPal Emulator&apos;s recording proxy, so it lands on API Requests,
          and a run never reaches live PayPal.
        </p>
      </div>

      <TargetIndicator
        target={target}
        proxyUrl={getProxyBaseUrl()}
        testId="workflows-target"
      />

      <CreateWorkflow />

      <section aria-labelledby="saved-workflows">
        <h2
          id="saved-workflows"
          className="text-base font-semibold text-zinc-100"
        >
          Saved workflows
        </h2>
        {workflows.length === 0 ? (
          <Card className="mt-3">
            <p className="text-sm text-zinc-300">No workflows saved yet.</p>
            <p className="mt-1 text-xs text-zinc-400">
              Start with the checkout example above, or add a request you
              already sent with &ldquo;Add to workflow&rdquo; on{" "}
              <Link
                href="/dashboard/requests"
                className="text-blue-400 underline underline-offset-2 hover:text-blue-300"
              >
                API Requests
              </Link>
              .
            </p>
          </Card>
        ) : (
          <div className="mt-3 overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900">
            <table className="w-full min-w-[36rem] text-left text-sm">
              <thead className="border-b border-zinc-800 text-xs text-zinc-400">
                <tr>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Workflow
                  </th>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Steps
                  </th>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Latest run in this mode
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800">
                {workflows.map((workflow) => {
                  const run = latest[workflow.id];
                  return (
                    <tr key={workflow.id}>
                      <td className="px-5 py-3">
                        <Link
                          href={`/dashboard/workflows/${workflow.id}`}
                          className="font-medium text-blue-400 underline-offset-2 hover:underline"
                        >
                          {workflow.name}
                        </Link>
                        {workflow.description && (
                          <p className="mt-0.5 text-xs text-zinc-400">
                            {workflow.description}
                          </p>
                        )}
                      </td>
                      <td className="px-5 py-3 text-zinc-300">
                        {workflow.steps.length}
                      </td>
                      <td className="px-5 py-3">
                        {run ? (
                          <span className="flex flex-wrap items-center gap-2">
                            <RunStatusChip status={run.status} />
                            <time
                              dateTime={run.startedAt}
                              className="text-xs text-zinc-400"
                            >
                              {fmtDateTimeMedium(run.startedAt)}
                            </time>
                          </span>
                        ) : (
                          <span className="text-xs text-zinc-400">
                            not run in this mode
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {unreadable.length > 0 && (
        <section
          aria-labelledby="unreadable-workflows"
          className="rounded-lg border border-amber-900/50 bg-amber-950/20 px-5 py-4"
        >
          <h2
            id="unreadable-workflows"
            className="text-sm font-semibold text-amber-300"
          >
            Files PayPal Emulator could not read as workflows
          </h2>
          <ul className="mt-2 space-y-1 text-xs text-amber-200">
            {unreadable.map((file) => (
              <li key={file.id}>
                <span className="font-mono">workflows/{file.id}.json</span>:{" "}
                {file.reason}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
