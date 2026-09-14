"use client";

/**
 * What the target answered: the status, how long it took, PayPal's debug id,
 * and the body.
 *
 * The live region is scoped to the status line rather than wrapping the pane,
 * because `CopyButton` carries an `aria-live="polite"` of its own for its
 * copied/failed outcome — nested live regions would re-announce the whole
 * response every time the body was copied.
 */

import { useEffect, useRef } from "react";
import { httpStatusClass } from "@/lib/format";
import type { TestLabTarget } from "@/lib/test-lab";
import { ButtonLink } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { ExpandJsonButton, JsonBlock } from "@/components/ui/json-view";
import { SectionLabel } from "@/components/ui/section-label";
import { TargetChip } from "@/components/dashboard/test-lab/response-console";

/** The last answer the Explorer got, as the pane needs it. */
export interface ExplorerAnswer {
  /** 0 when the request never reached a target. */
  status: number;
  body: string;
  debugId?: string;
  durationMs?: number;
  /** The `PayPal-Request-Id` that was sent, for the API Requests filter. */
  requestId?: string;
  target: TestLabTarget;
}

export function ResponsePane({
  answer,
  pending,
}: {
  answer: ExplorerAnswer | null;
  pending: boolean;
}) {
  const ref = useRef<HTMLElement>(null);

  // An answer that lands off-screen is an answer the developer misses. No-op
  // where the pane is already sticky and visible.
  useEffect(() => {
    if (answer) ref.current?.scrollIntoView({ block: "nearest" });
  }, [answer]);

  const requestsHref = answer?.requestId
    ? `/dashboard/requests?requestId=${encodeURIComponent(answer.requestId)}`
    : "/dashboard/requests";

  // Pretty-printed where the answer is JSON, verbatim where it is not: a
  // proxy error page or an empty body is still what the target said.
  let bodyText = answer?.body ?? "";
  try {
    bodyText = JSON.stringify(JSON.parse(bodyText), null, 2);
  } catch {
    // Not JSON. Leave it as it arrived.
  }

  return (
    <section
      ref={ref}
      aria-labelledby="explorer-response-title"
      className="scroll-mt-6 rounded-lg border border-zinc-800 bg-zinc-950"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-4 py-2.5">
        <SectionLabel as="h2" id="explorer-response-title" className="text-xs">
          Response
        </SectionLabel>
        {answer && (
          <div className="flex items-center gap-2">
            {/* A body worth reading full-screen is a body that exists: an
                empty 204 has nothing to expand. */}
            {bodyText && <ExpandJsonButton text={bodyText} title="Response" />}
            <CopyButton text={answer.body} label="Copy response body" />
          </div>
        )}
      </div>

      <div
        aria-live="polite"
        className="flex flex-wrap items-center gap-3 border-b border-zinc-800 px-4 py-2.5 text-xs"
      >
        {pending ? (
          <span className="text-zinc-400">Sending the request…</span>
        ) : answer ? (
          <>
            <span
              className={`font-mono font-semibold ${answer.status === 0 ? "text-red-400" : httpStatusClass(answer.status)}`}
            >
              {answer.status === 0 ? "network error" : answer.status}
            </span>
            {answer.durationMs !== undefined && (
              <span className="font-mono text-zinc-400">
                {answer.durationMs}ms
              </span>
            )}
            <TargetChip target={answer.target} />
            {answer.debugId && (
              <span className="break-all font-mono text-[11px] text-zinc-400">
                debug_id {answer.debugId}
              </span>
            )}
          </>
        ) : (
          <span className="text-zinc-400">No request sent yet</span>
        )}
      </div>

      {answer ? (
        <>
          {bodyText ? (
            <JsonBlock
              text={bodyText}
              className="max-h-[50vh] overflow-auto px-4 py-3 text-xs text-zinc-300"
            />
          ) : (
            <p className="px-4 py-3 font-mono text-xs text-zinc-400">
              This answer had an empty body.
            </p>
          )}
          <div className="border-t border-zinc-800 px-4 py-2.5">
            <ButtonLink
              href={requestsHref}
              size="sm"
              variant="link"
              className="text-blue-400 hover:text-blue-300"
            >
              Open in API Requests
            </ButtonLink>
            <p className="mt-1 text-xs text-zinc-400">
              {answer.requestId
                ? "The recorded call, filtered to the request id this send used."
                : "The recorded call, at the top of the list."}
            </p>
          </div>
        </>
      ) : (
        <p className="px-4 py-6 text-xs text-zinc-400">
          Send the request and the answer lands here: status, timing, PayPal
          debug id, and the body.
        </p>
      )}
    </section>
  );
}
