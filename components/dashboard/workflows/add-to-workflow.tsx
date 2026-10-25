"use client";

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { useServerAction } from "@/components/ui/use-server-action";
import { addStepToWorkflow, type AddStepResult } from "@/app/actions/workflow";
import type { WorkflowChoice } from "@/app/api/paypal-emulator/workflows/route";
import type { ExplorerDraft } from "@/lib/explorer/request";
import { MAX_WORKFLOW_NAME } from "@/lib/workflow";

/** The choice that starts a new workflow instead of adding to one. */
const NEW = "new";

/**
 * "Add to workflow": append the request in hand, a recorded call or an
 * Explorer draft, as the next step of a saved workflow, or start a new one
 * with it. The step keeps its concrete ids; the note after a save says where
 * to turn them into variables.
 *
 * The saved workflows are read when the form mounts, which is when a row's
 * or the Explorer's "Add to workflow" is opened, rather than by every render
 * of the page around it (GET /api/paypal-emulator/workflows says why).
 */
export function AddToWorkflow({
  source,
  className,
}: {
  source:
    | { kind: "recorded"; logId: string }
    | { kind: "explorer"; draft: ExplorerDraft };
  className?: string;
}) {
  const pickId = useId();
  const nameId = useId();
  const [workflows, setWorkflows] = useState<WorkflowChoice[] | null>(null);
  const [listFailed, setListFailed] = useState(false);
  // Null until the developer picks: the newest workflow once the list
  // arrives, so the default never jumps under a choice they made.
  const [picked, setPicked] = useState<string | null>(null);
  const choice = picked ?? workflows?.[0]?.id ?? NEW;
  const [name, setName] = useState("");
  const [added, setAdded] = useState<AddStepResult | null>(null);
  const { run, isPending, error } = useServerAction({
    fallbackError:
      "PayPal Emulator could not add the step. Open the workflow to see whether it was added, then try again.",
  });

  useEffect(() => {
    let cancelled = false;
    fetch("/api/paypal-emulator/workflows")
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as WorkflowChoice[];
      })
      .then((list) => {
        if (!cancelled) setWorkflows(list);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        console.error(
          "[paypal-emulator] could not list the saved workflows.",
          err,
        );
        setWorkflows([]);
        setListFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const loading = workflows === null;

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
            value={loading ? "" : choice}
            disabled={loading}
            onChange={(event) => setPicked(event.target.value)}
          >
            {loading ? (
              <option value="">Loading saved workflows…</option>
            ) : (
              <>
                {workflows.map((workflow) => (
                  <option key={workflow.id} value={workflow.id}>
                    {workflow.name}
                  </option>
                ))}
                <option value={NEW}>New workflow</option>
              </>
            )}
          </Select>
        </div>
        {!loading && choice === NEW && (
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
        <Button type="submit" size="md" disabled={loading || isPending}>
          {isPending ? "Adding step…" : "Add as a step"}
        </Button>
      </div>
      {listFailed && (
        <InlineError role="alert">
          PayPal Emulator could not list your saved workflows, so only a new
          workflow is offered. Reload the page to list them again.
        </InlineError>
      )}
      {error && <InlineError role="alert">{error}</InlineError>}
      <p role="status" className="mt-2 text-xs text-zinc-300">
        {added?.workflowId && (
          <>
            Added as step {added.stepNumber}.{" "}
            {added.masked &&
              "The recorded body held values PayPal Emulator masked: replace them before running. "}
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
