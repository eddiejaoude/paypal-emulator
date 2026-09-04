"use client";

/**
 * The generated paypal.catalog.ts, diffed against what the file holds now:
 * Copy it and paste it yourself, or Save to write it. Apply — which reads the
 * file — is its own control on the page (components/dashboard/catalog-apply).
 */

import { CopyButton } from "@/components/ui/copy-button";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";

export function DiffPanel({
  code,
  baseCode,
  dirty,
  isPending,
  saveMsg,
  saveErr,
  onSave,
}: {
  /** The source rendered from the working copy. */
  code: string;
  /** The source the file holds now — what `code` is diffed against. */
  baseCode: string;
  dirty: boolean;
  isPending: boolean;
  saveMsg: string | null;
  saveErr: string | null;
  onSave: () => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-xs text-zinc-400">
          paypal.catalog.ts{" "}
          {dirty && <span className="text-amber-400">· unsaved changes</span>}
        </span>
        <div className="flex items-center gap-2">
          <CopyButton text={code} label="Copy code" />
          <Button
            variant="primary"
            size="sm"
            onClick={onSave}
            disabled={!dirty || isPending}
            className="font-medium disabled:cursor-not-allowed"
          >
            {isPending ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>
      <CodeBlock code={code} prev={baseCode} className="max-h-[560px]" />
      {saveMsg && <span className="text-[11px] text-green-400">{saveMsg}</span>}
      {saveErr && <span className="text-[11px] text-red-400">{saveErr}</span>}
    </div>
  );
}
