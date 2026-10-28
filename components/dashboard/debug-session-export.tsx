"use client";

import { useId, useState, type SyntheticEvent } from "react";
import {
  exportDebugSession,
  type DebugSessionArchive,
} from "@/app/actions/debug-session";
import { Button } from "@/components/ui/button";
import { JsonBlock } from "@/components/ui/json-view";
import { useServerAction } from "@/components/ui/use-server-action";
import {
  EVIDENCE_SOURCE_LABEL,
  MAX_NOTES_CHARACTERS,
  type SessionFile,
} from "@/lib/debug-session";

/**
 * "Export debugging session" on a journey page (#360): preview, then decide.
 *
 * The preview is the archive. One Server Action call returns every file's
 * full text AND the zip built from those same strings, so what this panel
 * renders, what its byte counts measure and what Save writes cannot differ.
 * The preview remembers the notes and the record selection it was built
 * from; while either differs from what the panel shows (notes edited, a
 * record checked or unchecked whose rebuild has not landed, or failed), the
 * preview is stale and Save waits for a new one.
 *
 * Nothing leaves the machine: the zip is saved with a client-side blob, the
 * way the diagnostic bundle and the fixture library are, and Discard throws
 * the preview away without writing anything.
 */
export function DebugSessionExport({ journeyId }: { journeyId: string }) {
  const headingId = useId();
  const notesId = useId();
  const notesHintId = useId();
  const omissionsId = useId();
  const [notes, setNotes] = useState("");
  const [exclude, setExclude] = useState<readonly string[]>([]);
  const [preview, setPreview] = useState<{
    session: DebugSessionArchive;
    notes: string;
    exclude: readonly string[];
  } | null>(null);
  const [status, setStatus] = useState("");
  const { run, isPending, error, setError } = useServerAction({
    fallbackError:
      "PayPal Emulator could not build the debugging session. Nothing was saved: preview the export again.",
  });

  function build(nextExclude: readonly string[]) {
    setStatus("");
    run(() => exportDebugSession({ journeyId, notes, exclude: nextExclude }), {
      onSuccess: (result) => {
        if (!result.session) return;
        setPreview({ session: result.session, notes, exclude: nextExclude });
        setStatus(
          `Preview ready: ${result.session.files.length} files, ${result.session.totalBytes.toLocaleString("en-US")} bytes.`,
        );
      },
    });
  }

  function toggle(key: string, include: boolean) {
    const next = include
      ? exclude.filter((candidate) => candidate !== key)
      : [...exclude, key];
    setExclude(next);
    build(next);
  }

  function save() {
    if (!preview) return;
    const { session } = preview;
    const bytes = Uint8Array.from(atob(session.base64), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(
      new Blob([bytes], { type: "application/zip" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = session.fileName;
    a.click();
    URL.revokeObjectURL(url);
    setStatus(`Saved ${session.fileName}.`);
  }

  function discard() {
    setPreview(null);
    setExclude([]);
    setError(null);
    setStatus("Preview discarded. Nothing was saved.");
  }

  const notesStale = preview !== null && preview.notes !== notes;
  const stale =
    notesStale ||
    (preview !== null && !sameSelection(preview.exclude, exclude));
  const session = preview?.session;

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-lg border border-zinc-800 bg-zinc-900"
    >
      <div className="space-y-3 px-4 py-3.5">
        <h2 id={headingId} className="text-sm font-semibold text-zinc-100">
          Export debugging session
        </h2>
        <p className="text-xs leading-5 text-zinc-400">
          One folder of redacted files for a teammate or PayPal support: this
          trace, each request and response, webhook headers and payloads,
          forwarding attempts, error explanations and your notes. Built on this
          machine, shown in full before you save it, and never uploaded.
        </p>
        <div className="space-y-1">
          <label
            htmlFor={notesId}
            className="block text-xs font-medium text-zinc-200"
          >
            Reproduction notes
          </label>
          <textarea
            id={notesId}
            aria-describedby={notesHintId}
            value={notes}
            maxLength={MAX_NOTES_CHARACTERS}
            onChange={(event) => setNotes(event.target.value)}
            rows={3}
            className="w-full rounded border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
            placeholder="What you did, what you expected, and what happened instead."
          />
          <p id={notesHintId} className="text-xs text-zinc-400">
            Optional, up to {MAX_NOTES_CHARACTERS.toLocaleString("en-US")}{" "}
            characters. Credentials and personal details in your notes are
            redacted too.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!preview || stale ? (
            <Button
              variant="primary"
              onClick={() => build(exclude)}
              disabled={isPending}
            >
              {isPending
                ? "Building preview…"
                : stale
                  ? "Update preview"
                  : "Preview export"}
            </Button>
          ) : null}
          {preview ? (
            <>
              <Button
                variant="primary"
                onClick={save}
                disabled={isPending || stale}
              >
                Save debugging session
              </Button>
              <Button variant="ghost" onClick={discard} disabled={isPending}>
                Discard preview
              </Button>
            </>
          ) : null}
        </div>
        {stale && !isPending ? (
          <p className="text-xs text-amber-300">
            {notesStale
              ? "Your notes changed after this preview. Update the preview to include them before saving."
              : "The records to include changed after this preview. Update the preview before saving."}
          </p>
        ) : null}
        <p role="status" aria-live="polite" className="text-xs text-zinc-400">
          {status}
        </p>
        {error ? (
          <p role="alert" className="text-xs text-red-400">
            {error}
          </p>
        ) : null}
      </div>

      {session ? (
        <div className="space-y-4 border-t border-zinc-800 px-4 py-3.5">
          <p className="font-mono text-xs text-zinc-400">
            {session.fileName} · {session.totalBytes.toLocaleString("en-US")}{" "}
            bytes before zipping
          </p>

          <fieldset className="space-y-1.5" disabled={isPending}>
            <legend className="mb-1 text-xs font-medium text-zinc-200">
              Records to include
            </legend>
            {session.manifest.records.length === 0 ? (
              <p className="text-xs text-zinc-400">
                This journey holds no recorded request, delivery or resource
                snapshot.
              </p>
            ) : (
              session.manifest.records.map((record) => (
                <label
                  key={record.key}
                  className="flex min-h-6 items-start gap-2 text-xs text-zinc-300"
                >
                  <input
                    type="checkbox"
                    className="mt-0.5 size-4 accent-blue-500"
                    checked={!exclude.includes(record.key)}
                    onChange={(event) =>
                      toggle(record.key, event.target.checked)
                    }
                  />
                  <span>
                    <span className="font-mono">{record.label}</span>
                    <span className="block text-zinc-400">
                      {EVIDENCE_SOURCE_LABEL[record.source]}
                    </span>
                  </span>
                </label>
              ))
            )}
          </fieldset>

          <div className="space-y-1.5">
            <h3 id={omissionsId} className="text-xs font-medium text-zinc-200">
              Omitted, truncated, or unavailable
            </h3>
            {session.manifest.omissions.length === 0 ? (
              <p className="text-xs text-zinc-400">
                Nothing. Every record in the trace is included whole.
              </p>
            ) : (
              <ul
                aria-labelledby={omissionsId}
                className="list-disc space-y-1 pl-5 text-xs text-zinc-300"
              >
                {session.manifest.omissions.map((omission, index) => (
                  <li key={`${omission.record ?? "session"}-${index}`}>
                    <span className="font-medium">{omission.kind}</span>
                    {omission.record ? (
                      <span className="font-mono"> {omission.record}</span>
                    ) : null}
                    : {omission.detail}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="space-y-1.5">
            <h3 className="text-xs font-medium text-zinc-200">
              Files in {session.folder}
            </h3>
            <ul aria-label="Files" className="space-y-1">
              {session.files.map((file) => (
                <li key={file.name}>
                  <FilePreview file={file} />
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}
    </section>
  );
}

/** The same record keys, in any order. */
function sameSelection(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length && left.every((key) => right.includes(key))
  );
}

/**
 * One file of the preview, closed until the developer opens it. Its body is
 * only rendered while open: React renders a closed `<details>`'s children
 * into the DOM all the same, and JsonBlock builds a span per token, so a
 * preview near the 2 MiB archive limit would otherwise tokenize and mount
 * every file on first paint. The preview stays complete; a file is built
 * when it is read.
 */
function FilePreview({ file }: { file: SessionFile }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="rounded border border-zinc-800 bg-zinc-950"
      onToggle={(event: SyntheticEvent<HTMLDetailsElement>) =>
        setOpen(event.currentTarget.open)
      }
    >
      <summary className="cursor-pointer px-3 py-1.5 font-mono text-xs text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500">
        {file.name} · {file.bytes.toLocaleString("en-US")} bytes
      </summary>
      {!open ? null : file.name.endsWith(".json") ? (
        <JsonBlock
          text={file.text}
          label={file.name}
          className="max-h-80 overflow-auto border-t border-zinc-800 px-3 py-2 text-xs whitespace-pre"
        />
      ) : (
        <pre
          tabIndex={0}
          aria-label={file.name}
          className="max-h-80 overflow-auto border-t border-zinc-800 px-3 py-2 text-xs whitespace-pre-wrap text-zinc-300"
        >
          {file.text}
        </pre>
      )}
    </details>
  );
}
