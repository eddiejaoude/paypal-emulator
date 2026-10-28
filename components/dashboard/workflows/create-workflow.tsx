"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { InlineError } from "@/components/ui/inline-error";
import { Input } from "@/components/ui/input";
import { useServerAction } from "@/components/ui/use-server-action";
import { createWorkflow } from "@/app/actions/workflow";
import { MAX_WORKFLOW_NAME } from "@/lib/workflow";
import { DefinitionErrors } from "@/components/dashboard/workflows/definition-errors";

const FALLBACK =
  "PayPal Emulator could not create the workflow. Reload the page to see whether it " +
  "was saved, then try again.";

/**
 * The three ways a workflow starts: empty and named, as the checkout example,
 * or imported from a definition. Each lands on the new workflow's page.
 */
export function CreateWorkflow() {
  const router = useRouter();
  const nameId = useId();
  const importId = useId();
  const [name, setName] = useState("");
  const [definition, setDefinition] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const blank = useServerAction({ fallbackError: FALLBACK });
  const example = useServerAction({ fallbackError: FALLBACK });
  const imported = useServerAction({ fallbackError: FALLBACK });

  const open = (result: { workflowId?: string }) => {
    if (result.workflowId)
      router.push(`/dashboard/workflows/${result.workflowId}`);
  };

  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <Card>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            blank.run(() => createWorkflow({ kind: "blank", name }), {
              onSuccess: open,
            });
          }}
        >
          <h2 className="text-sm font-semibold text-zinc-100">
            Start an empty workflow
          </h2>
          <label htmlFor={nameId} className="mt-3 block text-xs text-zinc-400">
            Workflow name
          </label>
          <Input
            id={nameId}
            value={name}
            maxLength={MAX_WORKFLOW_NAME}
            onChange={(event) => setName(event.target.value)}
            placeholder="Subscription renewal"
            required
          />
          <Button
            type="submit"
            size="md"
            className="mt-3"
            disabled={blank.isPending}
          >
            {blank.isPending ? "Creating workflow…" : "Create workflow"}
          </Button>
          {blank.error && <InlineError role="alert">{blank.error}</InlineError>}
        </form>
      </Card>

      <Card>
        <h2 className="text-sm font-semibold text-zinc-100">
          Start from the checkout example
        </h2>
        <p className="mt-2 text-xs text-zinc-400">
          Create an order, pause for buyer approval, capture it, wait for the
          capture webhook, and refund part of it. Runs against the Local
          emulator and the PayPal sandbox.
        </p>
        <Button
          size="md"
          className="mt-3"
          disabled={example.isPending}
          onClick={() =>
            example.run(() => createWorkflow({ kind: "example" }), {
              onSuccess: open,
            })
          }
        >
          {example.isPending ? "Adding example…" : "Add the checkout example"}
        </Button>
        {example.error && (
          <InlineError role="alert">{example.error}</InlineError>
        )}
      </Card>

      <Card>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            imported.run(
              async () => {
                const result = await createWorkflow({
                  kind: "import",
                  definition,
                });
                setErrors(result.errors ?? []);
                return result;
              },
              { onSuccess: open },
            );
          }}
        >
          <h2 className="text-sm font-semibold text-zinc-100">
            Import a definition
          </h2>
          <label
            htmlFor={importId}
            className="mt-3 block text-xs text-zinc-400"
          >
            Workflow definition (JSON)
          </label>
          <textarea
            id={importId}
            value={definition}
            onChange={(event) => setDefinition(event.target.value)}
            rows={4}
            spellCheck={false}
            className="mt-1 w-full rounded border border-zinc-700 bg-zinc-800 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-zinc-500"
            required
          />
          <Button
            type="submit"
            size="md"
            className="mt-3"
            disabled={imported.isPending}
          >
            {imported.isPending ? "Importing workflow…" : "Import workflow"}
          </Button>
          {imported.error && (
            <InlineError role="alert">{imported.error}</InlineError>
          )}
          <DefinitionErrors errors={errors} />
        </form>
      </Card>
    </div>
  );
}
