"use client";

import { Fragment, useState } from "react";
import type { ApiLogEntry } from "@/lib/api-log-store";
import { buildCurlCommand } from "@/lib/curl";
import { explainPayPalError } from "@/lib/paypal-errors";
import { fmtTimeWithSeconds, httpStatusClass } from "@/lib/format";
import { IconChevron } from "@/components/ui/icons";
import { CopyButton } from "@/components/ui/copy-button";
import { EmptyRow } from "@/components/ui/empty-state";
import { RovingRow, RovingRowsProvider } from "@/components/ui/roving-rows";

/**
 * Rebuild a recorded request as a runnable curl command against the proxy.
 * The stored Authorization value is redacted, so the command substitutes
 * $PAYPAL_ACCESS_TOKEN — safe to paste anywhere.
 */
function curlFor(log: ApiLogEntry): string {
  // window is absent during the server render pass; the value only feeds the
  // clipboard on click, so a dev-port fallback is never user-visible.
  const origin =
    typeof window !== "undefined"
      ? window.location.origin
      : "http://localhost:2999";
  return buildCurlCommand({
    method: log.method,
    url: `${origin}/api/paypal${log.path}`,
    headers: log.requestHeaders,
    body: log.requestBody || undefined,
  });
}

const METHOD_STYLES: Record<string, string> = {
  GET: "bg-zinc-800 text-zinc-300",
  POST: "bg-blue-950 text-blue-400",
  PUT: "bg-amber-950 text-amber-400",
  PATCH: "bg-amber-950 text-amber-400",
  DELETE: "bg-red-950 text-red-400",
};

const TARGET_STYLES: Record<string, string> = {
  emulator: "border-violet-900/50 bg-violet-950/40 text-violet-400",
  sandbox: "border-green-900/50 bg-green-950/40 text-green-400",
  live: "border-red-900/50 bg-red-950/40 text-red-400",
};

function pretty(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/**
 * Plain-language explanation of a failed request, rendered under the
 * response body: what the error means, the likely cause, and the fix —
 * so deciphering INSTRUMENT_DECLINED never needs a search engine.
 */
function ErrorExplainer({ log }: { log: ApiLogEntry }) {
  const explanations = explainPayPalError(log.status, log.responseBody);
  if (explanations.length === 0) return null;

  return (
    <section>
      <p className="mb-1.5 text-xs font-semibold uppercase tracking-widest text-zinc-400">
        What this error means
      </p>
      <div className="space-y-2">
        {explanations.map((e) => (
          <div
            key={e.code}
            className="rounded-lg border border-red-900/40 bg-red-950/10 p-4"
          >
            <p className="font-mono text-xs font-semibold text-red-400">
              {e.code}
            </p>
            <p className="mt-1.5 text-xs text-zinc-300">{e.meaning}</p>
            <p className="mt-1 text-xs text-zinc-400">
              <span className="text-zinc-400">Likely cause:</span> {e.cause}
            </p>
            <p className="mt-1 text-xs text-zinc-400">
              <span className="text-zinc-400">Fix:</span> {e.fix}
            </p>
            {e.docsUrl && (
              <a
                href={e.docsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-2 inline-block text-xs text-blue-400 underline underline-offset-2 hover:text-blue-300"
              >
                PayPal docs →
              </a>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

function Body({ title, text }: { title: string; text: string }) {
  if (!text) return null;
  return (
    <section>
      <div className="mb-1.5 flex items-center justify-between">
        <p className="text-xs font-semibold uppercase tracking-widest text-zinc-400">
          {title}
        </p>
        <CopyButton text={text} label="Copy" />
      </div>
      <pre className="max-h-64 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-300">
        {pretty(text)}
      </pre>
    </section>
  );
}

export function RequestsClient({ logs }: { logs: ApiLogEntry[] }) {
  const [expandedId, setExpandedId] = useState<string | null>(null);

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900">
      {/* @container: the expanded detail panel below sizes itself to this
          scroll port (100cqw) instead of the wide table, so it reads without
          horizontal scrolling. */}
      <div className="@container overflow-x-auto">
        <table className="w-full min-w-[48rem] text-sm">
          <thead>
            <tr className="border-b border-zinc-800">
              <th className="w-8 px-3 py-3.5" />
              <th className="px-4 py-3.5 text-left font-medium text-zinc-400">
                Request
              </th>
              <th className="px-4 py-3.5 text-left font-medium text-zinc-400">
                Status
              </th>
              <th className="px-4 py-3.5 text-right font-medium text-zinc-400">
                Duration
              </th>
              <th className="px-4 py-3.5 text-left font-medium text-zinc-400">
                Target
              </th>
              <th className="px-4 py-3.5 text-left font-medium text-zinc-400">
                Debug ID
              </th>
              <th className="px-4 py-3.5 text-left font-medium text-zinc-400">
                Time
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-800">
            {logs.length === 0 && (
              <EmptyRow
                colSpan={7}
                message="No requests recorded yet."
                hint="Point your app's PAYPAL_API_BASE at /api/paypal and every call lands here."
              />
            )}
            <RovingRowsProvider count={logs.length}>
              {logs.map((log, i) => {
                const isOpen = expandedId === log.id;
                const toggle = () =>
                  setExpandedId((prev) => (prev === log.id ? null : log.id));
                return (
                  <Fragment key={log.id}>
                    <RovingRow
                      index={i}
                      onOpen={toggle}
                      label={`${log.method} ${log.path}`}
                      className={`transition-colors ${
                        isOpen ? "bg-zinc-800/60" : "hover:bg-zinc-800/40"
                      }`}
                    >
                      <td className="px-3 py-3.5">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setExpandedId((prev) =>
                              prev === log.id ? null : log.id,
                            );
                          }}
                          aria-expanded={isOpen}
                          aria-label={`${isOpen ? "Collapse" : "Expand"} request ${log.method} ${log.path}`}
                          className="flex h-11 w-11 items-center justify-center rounded text-zinc-500 transition-colors hover:text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500 sm:h-auto sm:w-auto sm:p-1"
                        >
                          <IconChevron open={isOpen} />
                        </button>
                      </td>
                      <td className="px-4 py-3.5">
                        <span
                          className={`mr-2 rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold ${METHOD_STYLES[log.method] ?? "bg-zinc-800 text-zinc-300"}`}
                        >
                          {log.method}
                        </span>
                        <span className="font-mono text-xs text-zinc-300">
                          {log.path}
                        </span>
                      </td>
                      <td className="px-4 py-3.5">
                        <span
                          className={`font-mono text-xs font-semibold ${log.status === 0 ? "text-red-400" : httpStatusClass(log.status)}`}
                        >
                          {log.status === 0 ? "network error" : log.status}
                        </span>
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono text-xs text-zinc-400">
                        {log.durationMs}ms
                      </td>
                      <td className="px-4 py-3.5">
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${TARGET_STYLES[log.target] ?? TARGET_STYLES.emulator}`}
                        >
                          {log.target}
                        </span>
                      </td>
                      <td className="px-4 py-3.5 font-mono text-[11px] text-zinc-400">
                        {log.debugId ?? "—"}
                      </td>
                      <td className="px-4 py-3.5 text-xs text-zinc-400">
                        {fmtTimeWithSeconds(log.createdAt)}
                      </td>
                    </RovingRow>
                    {isOpen && (
                      <tr className="bg-zinc-900/80">
                        <td colSpan={7} className="p-0">
                          <div className="sticky left-0 w-[100cqw] space-y-4 px-5 pb-5 pt-3">
                            <section>
                              <div className="mb-1.5 flex items-center justify-between">
                                <p className="text-xs font-semibold uppercase tracking-widest text-zinc-400">
                                  Request headers{" "}
                                  <span className="normal-case tracking-normal text-zinc-400">
                                    (credentials redacted)
                                  </span>
                                </p>
                                <CopyButton
                                  text={curlFor(log)}
                                  label="Copy as curl"
                                />
                              </div>
                              <pre className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-400">
                                {Object.entries(log.requestHeaders)
                                  .map(([k, v]) => `${k}: ${v}`)
                                  .join("\n") || "(none)"}
                              </pre>
                            </section>
                            <Body title="Request body" text={log.requestBody} />
                            <Body
                              title="Response body"
                              text={log.responseBody}
                            />
                            <ErrorExplainer log={log} />
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </RovingRowsProvider>
          </tbody>
        </table>
      </div>
      <div className="border-t border-zinc-800 px-5 py-3">
        <p className="text-xs text-zinc-400">
          {logs.length} recorded requests (newest 100 shown, last 500 kept) ·
          click a row for headers and bodies
        </p>
      </div>
    </div>
  );
}
