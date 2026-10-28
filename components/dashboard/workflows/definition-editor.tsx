"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { InlineError } from "@/components/ui/inline-error";
import { useServerAction } from "@/components/ui/use-server-action";
import { deleteWorkflow, saveWorkflowDefinition } from "@/app/actions/workflow";
import { DefinitionErrors } from "@/components/dashboard/workflows/definition-errors";

/**
 * The workflow's definition as the text it is on disk, editable in place.
 * The declarative format IS the editor (lib/workflow.ts): what is typed here
 * is what the runner reads, validated on save, and what Copy hands to
 * another PayPal Emulator's Import.
 */
export function DefinitionEditor({
  workflowId,
  initial,
}: {
  workflowId: string;
  initial: string;
}) {
  const router = useRouter();
  const editorId = useId();
  const [text, setText] = useState(initial);
  const [errors, setErrors] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const save = useServerAction({
    fallbackError:
      "PayPal Emulator could not save the definition. Reload the page to see what is saved, then try again.",
  });
  const remove = useServerAction({
    fallbackError:
      "PayPal Emulator could not delete the workflow. Reload the page to see whether it is gone, then try again.",
  });

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        setSaved(false);
        save.run(
          async () => {
            const result = await saveWorkflowDefinition({
              workflowId,
              definition: text,
            });
            setErrors(result.errors ?? []);
            return result;
          },
          { onSuccess: () => setSaved(true) },
        );
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label
          htmlFor={editorId}
          className="text-sm font-semibold text-zinc-100"
        >
          Definition
        </label>
        <CopyButton text={text} label="Copy definition" />
      </div>
      <p className="mt-1 text-xs text-zinc-400">
        Steps run in order. Write{" "}
        <code className="font-mono">{"{{name}}"}</code> to use a value an
        earlier step extracted. PayPal Emulator mints the bearer token and a
        PayPal-Request-Id for each step PayPal documents one for, so neither
        belongs here.
      </p>
      <textarea
        id={editorId}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          setSaved(false);
        }}
        rows={24}
        spellCheck={false}
        aria-describedby={errors.length > 0 ? `${editorId}-errors` : undefined}
        className="mt-2 w-full rounded border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs leading-relaxed text-zinc-100 outline-none focus:border-zinc-500"
      />
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          size="md"
          variant="primary"
          disabled={save.isPending}
        >
          {save.isPending ? "Saving changes…" : "Save changes"}
        </Button>
        <p role="status" className="text-xs text-green-400">
          {saved ? "Saved." : ""}
        </p>
        <div className="ml-auto flex items-center gap-2">
          {confirming ? (
            <>
              <span className="text-xs text-zinc-300">
                Delete this workflow and its runs in this mode?
              </span>
              <Button
                variant="danger"
                size="md"
                disabled={remove.isPending}
                onClick={() =>
                  remove.run(() => deleteWorkflow(workflowId), {
                    onSuccess: () => router.push("/dashboard/workflows"),
                  })
                }
              >
                {remove.isPending ? "Deleting workflow…" : "Delete workflow"}
              </Button>
              <Button size="md" onClick={() => setConfirming(false)}>
                Keep workflow
              </Button>
            </>
          ) : (
            <Button
              variant="danger"
              size="md"
              onClick={() => setConfirming(true)}
            >
              Delete workflow
            </Button>
          )}
        </div>
      </div>
      {save.error && <InlineError role="alert">{save.error}</InlineError>}
      {remove.error && <InlineError role="alert">{remove.error}</InlineError>}
      <div id={`${editorId}-errors`}>
        <DefinitionErrors errors={errors} />
      </div>
    </form>
  );
}
