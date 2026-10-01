"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { useServerAction } from "@/components/ui/use-server-action";
import { addStepToWorkflow, type AddStepResult } from "@/app/actions/workflow";
import type { ExplorerDraft } from "@/lib/explorer/request";
import { MAX_WORKFLOW_NAME } from "@/lib/workflow";

/** A saved workflow, as the picker lists it. */
export interface WorkflowChoice {
  id: string;
  name: string;
}

/** The choice that starts a new workflow instead of adding to one. */
const NEW = "new";

/**
 * "Add to workflow": append the request in hand, a recorded call or an
 * Explorer draft, as the next step of a saved workflow, or start a new one
 * with it. The step keeps its concrete ids; the note after a save says where
 * to turn them into variables.
 */
export function AddToWorkflow({
  source,
  workflows,
  className,
}: {
  source:
    | { kind: "recorded"; logId: string }
    | { kind: "explorer"; draft: ExplorerDraft };
  workflows: WorkflowChoice[];
  className?: string;
}) {
  const pickId = useId();
  const nameId = useId();
  const [choice, setChoice] = useState(workflows[0]?.id ?? NEW);
  const [name, setName] = useState("");
  const [added, setAdded] = useState<AddStepResult | null>(null);
  const { run, isPending, error } = useServerAction({
    fallbackError:
      "Studio could not add the step. Open the workflow to see whether it was added, then try again.",
  });

  return (
    <form
      aria-label="Add to workflow"
      className={className}
      onSubmit={(event) => {
        event.preventDefault();
        setAdded(null);
        run(
          () =>
            addStepToWorkflow({
              source,
              target:
                choice === NEW ? { newName: name } : { workflowId: choice },
            }),
          { onSuccess: setAdded },
        );
      }}
    >
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-48 flex-1">
          <label htmlFor={pickId} className="block text-xs text-zinc-400">
            Workflow
          </label>
          <Select
            id={pickId}
            value={choice}
            onChange={(event) => setChoice(event.target.value)}
          >
            {workflows.map((workflow) => (
              <option key={workflow.id} value={workflow.id}>
                {workflow.name}
              </option>
            ))}
            <option value={NEW}>New workflow</option>
          </Select>
        </div>
        {choice === NEW && (
          <div className="min-w-48 flex-1">
            <label htmlFor={nameId} className="block text-xs text-zinc-400">
              New workflow name
            </label>
            <Input
              id={nameId}
              value={name}
              maxLength={MAX_WORKFLOW_NAME}
              onChange={(event) => setName(event.target.value)}
              required
            />
          </div>
        )}
        <Button type="submit" size="md" disabled={isPending}>
          {isPending ? "Adding step…" : "Add as a step"}
        </Button>
      </div>
      {error && <InlineError role="alert">{error}</InlineError>}
      <p role="status" className="mt-2 text-xs text-zinc-300">
        {added?.workflowId && (
          <>
            Added as step {added.stepNumber}.{" "}
            {added.masked &&
              "The recorded body held values Studio masked: replace them before running. "}
            Replace ids from this call with variables such as{" "}
            <code className="font-mono">{"{{order_id}}"}</code> in the
            definition.{" "}
            <Link
              href={`/dashboard/workflows/${added.workflowId}`}
              className="text-blue-400 underline underline-offset-2 hover:text-blue-300"
            >
              Open the workflow
            </Link>
          </>
        )}
      </p>
    </form>
  );
}
