import Link from "next/link";
import { Card } from "@/components/ui/card";
import { SectionLabel } from "@/components/ui/section-label";
import { fmtDateTimeMedium } from "@/lib/format";
import { TEST_LAB_TARGET_LABELS } from "@/lib/test-lab";
import type { StepRecord, WorkflowRun } from "@/lib/workflow-runner";
import type { WorkflowStep } from "@/lib/workflow";
import {
  ResumeRunButton,
  RetryRunButton,
} from "@/components/dashboard/workflows/run-controls";
import {
  RunStatusChip,
  StepStatusChip,
} from "@/components/dashboard/workflows/status";

/**
 * One workflow run as the run page shows it: what state it is in, the first
 * failure stated as step, check, expected and observed with a link to the
 * recorded call, the approval pause with its link, and every step's own
 * record. Server-rendered; only the buttons are client code.
 */

const LINK = "text-blue-400 underline underline-offset-2 hover:text-blue-300";

function requestHref(step: {
  logId?: string;
  requestId?: string;
}): string | null {
  if (step.logId)
    return `/dashboard/requests?log=${encodeURIComponent(step.logId)}`;
  if (step.requestId) {
    return `/dashboard/requests?requestId=${encodeURIComponent(step.requestId)}`;
  }
  return null;
}

function StepDetail({ record, index }: { record: StepRecord; index: number }) {
  const href = requestHref(record);
  return (
    <li className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-zinc-100">
          Step {index + 1}: {record.name}
        </h3>
        <StepStatusChip status={record.status} />
        {record.attempts > 1 && (
          <span className="text-xs text-zinc-400">
            sent {record.attempts} times in this run
          </span>
        )}
      </div>

      {record.request && (
        <p className="mt-2 font-mono text-xs break-all text-zinc-300">
          {record.request.method} {record.request.path}
          {record.response && (
            <>
              {" "}
              answered {record.response.status} in {record.response.durationMs}{" "}
              ms
            </>
          )}
        </p>
      )}
      {(record.requestId || href) && (
        <p className="mt-1 text-xs text-zinc-400">
          {record.requestId && (
            <>
              PayPal-Request-Id{" "}
              <span className="font-mono break-all text-zinc-300">
                {record.requestId}
              </span>
              {". "}
            </>
          )}
          {href && (
            <Link href={href} className={LINK}>
              Open the recorded request for step {index + 1}
            </Link>
          )}
        </p>
      )}
      {record.evidence && (
        <p className="mt-1 text-xs text-zinc-400">{record.evidence}</p>
      )}
      {record.error && (
        <p className="mt-2 text-xs text-red-400">{record.error}</p>
      )}

      {record.assertions.length > 0 && (
        <table className="mt-3 w-full text-left text-xs">
          <caption className="sr-only">Assertions for step {index + 1}</caption>
          <thead className="text-zinc-400">
            <tr>
              <th scope="col" className="py-1 pr-3 font-medium">
                Check
              </th>
              <th scope="col" className="py-1 pr-3 font-medium">
                Expected
              </th>
              <th scope="col" className="py-1 pr-3 font-medium">
                Observed
              </th>
              <th scope="col" className="py-1 font-medium">
                Result
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-800 text-zinc-300">
            {record.assertions.map((result, i) => (
              <tr key={i}>
                <td className="py-1 pr-3">{result.label}</td>
                <td className="py-1 pr-3 font-mono break-all">
                  {result.expected}
                </td>
                <td className="py-1 pr-3 font-mono break-all">
                  {result.observed}
                </td>
                <td
                  className={`py-1 font-medium ${result.passed ? "text-green-400" : "text-red-400"}`}
                >
                  {result.passed ? "passed" : "failed"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {Object.keys(record.extracted).length > 0 && (
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
          {Object.entries(record.extracted).map(([name, value]) => (
            <div key={name} className="contents">
              <dt className="font-mono text-zinc-400">{`{{${name}}}`}</dt>
              <dd className="font-mono break-all text-zinc-300">{value}</dd>
            </div>
          ))}
        </dl>
      )}

      {(record.request?.body !== undefined || record.response) && (
        <details className="mt-3 text-xs">
          <summary className="cursor-pointer text-zinc-400 hover:text-zinc-200">
            Request and response for step {index + 1} (credentials redacted)
          </summary>
          {record.request && (
            <div className="mt-2">
              <SectionLabel as="p">Request headers</SectionLabel>
              <pre className="mt-1 overflow-x-auto rounded border border-zinc-800 bg-zinc-950 p-2 font-mono text-zinc-400">
                {Object.entries(record.request.headers)
                  .map(([name, value]) => `${name}: ${value}`)
                  .join("\n") ||
                  "(none besides the bearer token PayPal Emulator mints)"}
              </pre>
            </div>
          )}
          {record.request?.body !== undefined && (
            <div className="mt-2">
              <SectionLabel as="p">Request body</SectionLabel>
              <pre className="mt-1 overflow-x-auto rounded border border-zinc-800 bg-zinc-950 p-2 font-mono text-zinc-400">
                {record.request.body}
              </pre>
            </div>
          )}
          {record.response && (
            <div className="mt-2">
              <SectionLabel as="p">Response body</SectionLabel>
              <pre className="mt-1 overflow-x-auto rounded border border-zinc-800 bg-zinc-950 p-2 font-mono text-zinc-400">
                {record.response.body || "(empty)"}
              </pre>
            </div>
          )}
        </details>
      )}
    </li>
  );
}

export function RunView({
  run,
  parity,
}: {
  run: WorkflowRun;
  /** The run-level evidence statement (parityNote in lib/workflow-runner). */
  parity: string;
}) {
  const failure = run.firstFailure;
  const failedStep = failure ? run.steps[failure.index] : undefined;
  const failureHref = failure ? requestHref(failure) : null;
  const paused = run.status === "paused" ? run.steps[run.nextStep] : undefined;

  return (
    <section aria-labelledby="run-heading" className="flex flex-col gap-4">
      <Card>
        <div role="status" className="flex flex-wrap items-center gap-3">
          <h2 id="run-heading" className="text-base font-semibold text-zinc-50">
            Run {run.id}
          </h2>
          <RunStatusChip status={run.status} />
          <span className="text-xs text-zinc-400">
            against the {TEST_LAB_TARGET_LABELS[run.target]}, started{" "}
            <time dateTime={run.startedAt}>
              {fmtDateTimeMedium(run.startedAt)}
            </time>
          </span>
        </div>
        <p className="mt-2 text-xs text-zinc-400">{parity}</p>
      </Card>

      {failure && (
        <div
          role="alert"
          className="rounded-lg border border-red-900/60 bg-red-950/30 px-5 py-4"
        >
          <p className="text-sm font-semibold text-red-300">
            Step {failure.index + 1} ({failure.stepName}) failed:{" "}
            {failure.check}
          </p>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs text-red-200">
            {failure.expected !== undefined && (
              <>
                <dt className="text-red-300">Expected</dt>
                <dd className="font-mono break-all">{failure.expected}</dd>
              </>
            )}
            <dt className="text-red-300">Observed</dt>
            <dd className="font-mono break-all">{failure.observed}</dd>
          </dl>
          <div className="mt-3 flex flex-wrap items-center gap-4">
            {failureHref && (
              <Link href={failureHref} className={LINK}>
                Open the API request that failed
              </Link>
            )}
            {run.status === "failed" && failedStep && (
              <RetryRunButton
                workflowId={run.workflowId}
                runId={run.id}
                stepNumber={failure.index + 1}
              />
            )}
          </div>
        </div>
      )}

      {paused && (
        <div className="rounded-lg border border-amber-900/60 bg-amber-950/30 px-5 py-4">
          <p className="text-sm font-semibold text-amber-300">
            Step {run.nextStep + 1} ({paused.name}) is waiting for the buyer
          </p>
          <p className="mt-1 text-xs text-amber-200">
            {run.target === "emulator"
              ? "The link opens PayPal Emulator's buyer approval page. Approve there, come back, and resume."
              : "The link opens PayPal's sandbox checkout. Sign in with a sandbox personal account from Accounts, approve, come back, and resume."}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-4">
            {paused.approvalUrl && (
              <a
                href={paused.approvalUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={LINK}
              >
                Open the approval page (new tab)
              </a>
            )}
            <ResumeRunButton workflowId={run.workflowId} runId={run.id} />
          </div>
        </div>
      )}

      <ol className="flex flex-col gap-3">
        {run.steps.map((record, index) => (
          <StepDetail key={index} record={record} index={index} />
        ))}
      </ol>
    </section>
  );
}

/** The definition's steps, for a workflow with no run to show yet. */
export function StepOutline({ steps }: { steps: WorkflowStep[] }) {
  if (steps.length === 0) {
    return (
      <p className="text-sm text-zinc-400">
        No steps yet. Add a request from API Requests or the API Explorer with
        &ldquo;Add to workflow&rdquo;, or write steps in the definition below.
      </p>
    );
  }
  return (
    <ol className="flex flex-col gap-2">
      {steps.map((step, index) => (
        <li
          key={index}
          className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-4 py-3 text-sm"
        >
          <span className="font-semibold text-zinc-100">
            Step {index + 1}: {step.name}
          </span>
          <p className="mt-1 font-mono text-xs break-all text-zinc-400">
            {step.kind === "request"
              ? `${step.method} ${step.path}`
              : `Pause for buyer approval at ${step.url}`}
          </p>
          {step.kind === "request" && (
            <p className="mt-1 text-xs text-zinc-400">
              {step.extract.length} extracted{" "}
              {step.extract.length === 1 ? "value" : "values"},{" "}
              {step.assert.length}{" "}
              {step.assert.length === 1 ? "assertion" : "assertions"}
              {step.continueOnFailure ? ", continues on failure" : ""}
            </p>
          )}
        </li>
      ))}
    </ol>
  );
}
