"use client";

import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { useServerAction } from "@/components/ui/use-server-action";
import {
  resumeWorkflowRun,
  retryWorkflowRun,
  runWorkflow,
  type RunActionResult,
} from "@/app/actions/workflow";

/**
 * The three buttons that drive a run: start one, resume one paused at a
 * buyer approval, retry one from its first failure. Each lands on the run it
 * produced, so the page shows the answer to the press rather than whichever
 * run the URL happened to name before it.
 */
function RunButton({
  workflowId,
  label,
  pendingLabel,
  variant,
  action,
  fallbackError,
}: {
  workflowId: string;
  label: string;
  pendingLabel: string;
  variant: "primary" | "default";
  action: () => Promise<RunActionResult>;
  fallbackError: string;
}) {
  const router = useRouter();
  const { run, isPending, error } = useServerAction({ fallbackError });
  return (
    <div>
      <Button
        variant={variant}
        size="lg"
        disabled={isPending}
        aria-busy={isPending}
        onClick={() =>
          run(action, {
            onSuccess: (result) => {
              if (result.runId) {
                router.replace(
                  `/dashboard/workflows/${workflowId}?run=${result.runId}`,
                  { scroll: false },
                );
              }
            },
          })
        }
      >
        {isPending ? pendingLabel : label}
      </Button>
      {error && <InlineError role="alert">{error}</InlineError>}
    </div>
  );
}

export function RunWorkflowButton({ workflowId }: { workflowId: string }) {
  return (
    <RunButton
      workflowId={workflowId}
      label="Run workflow"
      pendingLabel="Running workflow…"
      variant="primary"
      action={() => runWorkflow(workflowId)}
      fallbackError="PayPal Emulator could not start the run. Reload the page to see whether it started, then try again."
    />
  );
}

export function ResumeRunButton({
  workflowId,
  runId,
}: {
  workflowId: string;
  runId: string;
}) {
  return (
    <RunButton
      workflowId={workflowId}
      label="Buyer approved, resume run"
      pendingLabel="Resuming run…"
      variant="primary"
      action={() => resumeWorkflowRun(runId)}
      fallbackError="PayPal Emulator could not resume the run. Reload the page to see where it stands, then try again."
    />
  );
}

export function RetryRunButton({
  workflowId,
  runId,
  stepNumber,
}: {
  workflowId: string;
  runId: string;
  stepNumber: number;
}) {
  return (
    <RunButton
      workflowId={workflowId}
      label={`Retry from step ${stepNumber}`}
      pendingLabel="Retrying…"
      variant="default"
      action={() => retryWorkflowRun(runId)}
      fallbackError="PayPal Emulator could not retry the run. Reload the page to see where it stands, then try again."
    />
  );
}
