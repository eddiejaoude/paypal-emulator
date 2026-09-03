"use client";

import { useState } from "react";
import { getDiagnosticBundle } from "@/app/actions/diagnostics";

/**
 * "Diagnostic bundle" in Settings — preview, then decide.
 *
 * The developer sees the EXACT bytes before anything is saved: the JSON the
 * Server Action returned is serialised once, into `json`, and that one string
 * is what the `<pre>` renders, what the byte count measures, and what the
 * blob is built from. There is no second serialisation that could differ.
 *
 * The download is entirely client-side (`URL.createObjectURL`) — no upload
 * endpoint exists, and this component makes no `fetch` of its own. Cancel
 * throws the preview away without writing anything.
 */

type State = "idle" | "loading" | "ready" | "error";

export function DiagnosticBundleSection() {
  const [state, setState] = useState<State>("idle");
  const [json, setJson] = useState("");
  const [filename, setFilename] = useState("");
  const [error, setError] = useState("");

  async function preview() {
    setState("loading");
    setError("");
    try {
      const bundle = await getDiagnosticBundle();
      setJson(JSON.stringify(bundle, null, 2));
      // Colons and dots are not portable in a filename on every OS.
      setFilename(
        `paypal-studio-diagnostics-${bundle.generatedAt.replace(/[:.]/g, "-")}.json`,
      );
      setState("ready");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not build the bundle",
      );
      setState("error");
    }
  }

  function download() {
    const blob = new Blob([json + "\n"], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  function cancel() {
    setState("idle");
    setJson("");
    setFilename("");
  }

  // The count the developer is entitled to before approving an export is the
  // size of the FILE, so measure encoded bytes — not UTF-16 string length.
  const bytes = new TextEncoder().encode(json).length;

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900">
      <div className="flex items-start justify-between gap-3 px-4 py-3.5">
        <p className="text-xs text-zinc-400">
          Assembled locally, shown in full before you save it, and never
          uploaded anywhere.
        </p>
        {state === "idle" || state === "error" ? (
          <button
            type="button"
            onClick={preview}
            className="flex-shrink-0 rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 transition-colors hover:bg-zinc-700 hover:text-zinc-50"
          >
            Preview bundle
          </button>
        ) : null}
        {state === "loading" ? (
          <span className="flex-shrink-0 px-3 py-1.5 text-xs text-zinc-400">
            Building…
          </span>
        ) : null}
      </div>

      {state === "error" ? (
        <p
          role="alert"
          className="border-t border-zinc-800 px-4 py-3 text-xs text-red-400"
        >
          {error}
        </p>
      ) : null}

      {state === "ready" ? (
        <div className="border-t border-zinc-800">
          <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5">
            <span className="font-mono text-xs text-zinc-400">
              {filename} · {bytes.toLocaleString("en-US")} bytes
            </span>
          </div>
          <pre
            data-diagnostic-bundle
            className="max-h-80 overflow-auto px-4 py-4 font-mono text-xs leading-relaxed text-zinc-300 whitespace-pre"
          >
            {json}
          </pre>
          <div className="flex items-center gap-2 border-t border-zinc-800 px-4 py-3">
            <button
              type="button"
              onClick={download}
              className="rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 transition-colors hover:bg-zinc-700 hover:text-zinc-50"
            >
              Download bundle
            </button>
            <button
              type="button"
              onClick={cancel}
              className="rounded-md px-3 py-1.5 text-xs text-zinc-400 transition-colors hover:text-zinc-200"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
