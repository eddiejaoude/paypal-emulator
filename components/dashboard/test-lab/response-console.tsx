"use client";

/**
 * The Test Lab's single response panel and the target chip beside it. Every
 * panel reports into this one console, so the last call is on screen whichever
 * form fired it — the {@link Report} callback each panel takes is its handle
 * on it.
 */

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import type { SandboxResult } from "@/app/actions/sandbox";
import { TEST_LAB_TARGET_LABELS, type TestLabTarget } from "@/lib/test-lab";
import { isSafeHttpUrl } from "@/components/dashboard/test-lab/safe-url";
import { JsonBlock } from "@/components/ui/json-view";
import { SectionLabel } from "@/components/ui/section-label";
import { environmentChipStyles } from "@/components/ui/environment-chip";
import { subscriberHref } from "@/lib/subscriber-href";

/** The last call the page made, whichever section fired it. */
export interface ConsoleEntry {
  /** Section that fired it — the console is shared, so it has to say. */
  from: string;
  result: SandboxResult;
}

/** Hands a section's result to the one shared console. */
export type Report = (result: SandboxResult) => void;

/**
 * The target, next to the console that shows what it answered. The page names
 * it once at the top too; this is the copy that is still on screen when the
 * developer has scrolled to a form and is about to press something.
 */
export function TargetChip({ target }: { target: TestLabTarget }) {
  return (
    <span
      data-testid="console-target"
      className={`flex-shrink-0 rounded border px-2 py-0.5 text-[10px] font-medium ${environmentChipStyles[target]}`}
    >
      {TEST_LAB_TARGET_LABELS[target]}
    </span>
  );
}

// ─── Response console ─────────────────────────────────────────────────────────

/**
 * The page's single response panel. Every section reports into it, so the last
 * call is on screen whichever form fired it — instead of four per-section
 * panels sitting dead until their own form runs.
 *
 * Sticky beside the forms on wide screens; scrolled into view on narrow ones,
 * where it sits above them.
 */
export function ResponseConsole({
  entry,
  target,
}: {
  entry: ConsoleEntry | null;
  target: TestLabTarget;
}) {
  const [reqOpen, setReqOpen] = useState(false);
  const ref = useRef<HTMLElement>(null);

  // A response that lands off-screen is a response the developer misses.
  // No-op where the console is already sticky and visible.
  useEffect(() => {
    if (entry) ref.current?.scrollIntoView({ block: "nearest" });
  }, [entry]);

  const result = entry?.result ?? null;

  // On the emulator the approve step is the panel's in-place control
  // (buyer-approval.tsx, #1022). A chip linking the emulator's absolute
  // approve URL would be a second route to the standalone page, in a new tab,
  // whose "Back to PayPal Emulator" skips the capture step (#1091). On PayPal's sandbox
  // that URL is the only route, so the chip stays there.
  const chips = Object.entries(result?.meta ?? {}).filter(
    ([k]) => !(target === "emulator" && k === "approveUrl"),
  );

  // 204 is a success PayPal answers with for void — labelling it "Error"
  // (the old fallback) contradicted the green status and the response body.
  const statusText = !result
    ? ""
    : result.statusCode
      ? `${result.statusCode} ${result.statusCode === 201 ? "Created" : result.statusCode === 202 ? "Accepted" : result.statusCode === 204 ? "No Content" : result.statusCode === 200 ? "OK" : "Error"}`
      : result.success
        ? "OK"
        : "Error";

  return (
    <section
      ref={ref}
      aria-labelledby="sandbox-console-title"
      aria-live="polite"
      className="scroll-mt-6 rounded-lg border border-zinc-800 bg-zinc-950 text-xs"
    >
      <div className="flex items-center justify-between gap-3 border-b border-zinc-800 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <SectionLabel id="sandbox-console-title" className="text-[10px]">
            Response
          </SectionLabel>
          <TargetChip target={target} />
        </div>
        {entry && (
          <span className="truncate text-[11px] text-zinc-400">
            {entry.from}
          </span>
        )}
      </div>

      {!result ? (
        <p className="px-4 py-3 text-xs text-zinc-400">
          Response will appear here
        </p>
      ) : (
        <>
          {/* Endpoint + status bar */}
          <div className="flex items-center justify-between gap-3 border-b border-zinc-800 px-4 py-2.5">
            <div className="flex items-center gap-2 min-w-0">
              <span className="flex-shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-zinc-300">
                {result.method}
              </span>
              <span className="truncate font-mono text-zinc-400">
                {result.endpoint}
              </span>
            </div>
            <span
              className={`flex-shrink-0 font-mono font-semibold ${result.success ? "text-green-400" : "text-red-400"}`}
            >
              {statusText}
            </span>
          </div>

          {/* Meta chips (orderId, sandbox approveUrl, etc.) */}
          {chips.length > 0 && (
            <div className="flex flex-wrap gap-2 border-b border-zinc-800 px-4 py-2.5">
              {chips.map(([k, v]) => (
                <div
                  key={k}
                  className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-900 px-2 py-1"
                >
                  <span className="text-zinc-400">{k}:</span>
                  {k === "approveUrl" && isSafeHttpUrl(v) ? (
                    <a
                      href={v}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="max-w-[240px] truncate font-mono text-blue-400 underline underline-offset-2 hover:text-blue-300"
                    >
                      Open approval page <span aria-hidden="true">↗</span>
                      <span className="sr-only">(opens in a new tab)</span>
                    </a>
                  ) : k === "orderId" ? (
                    <Link
                      href={`/dashboard/payments/${v}`}
                      className="font-mono text-blue-400 underline underline-offset-2 hover:text-blue-300"
                    >
                      {v} <span aria-hidden="true">→</span>
                    </Link>
                  ) : k === "subscriptionId" ? (
                    <Link
                      href={subscriberHref(v)}
                      className="font-mono text-blue-400 underline underline-offset-2 hover:text-blue-300"
                    >
                      {v} <span aria-hidden="true">→</span>
                    </Link>
                  ) : (
                    <span className="font-mono text-zinc-200">{v}</span>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Error */}
          {result.error && (
            <div className="border-b border-zinc-800 bg-red-950/20 px-4 py-3">
              <p className="font-mono text-red-400">{result.error}</p>
            </div>
          )}

          {/* Request (collapsible) */}
          {result.requestBody != null && (
            <div className="border-b border-zinc-800">
              <Button
                variant="ghost"
                size="none"
                onClick={() => setReqOpen((o) => !o)}
                className="w-full justify-between px-4 py-2"
              >
                <span>Request body</span>
                <span className="font-mono">{reqOpen ? "−" : "+"}</span>
              </Button>
              {reqOpen && (
                <JsonBlock
                  text={JSON.stringify(result.requestBody, null, 2)}
                  label="Request body"
                  className="overflow-x-auto px-4 pb-3"
                />
              )}
            </div>
          )}

          {/* Response — any JSON shape the API answers with */}
          {result.responseBody != null && (
            <JsonBlock
              text={JSON.stringify(result.responseBody, null, 2)}
              label="Response body"
              className="max-h-[50vh] overflow-auto px-4 py-3"
            />
          )}
        </>
      )}
    </section>
  );
}
