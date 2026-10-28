"use client";

/**
 * The exact request the Explorer is about to send, rendered before anything is
 * pressed.
 *
 * It is also where a developer finds out why Send is disabled: when
 * `buildExplorerRequest` refuses a draft, its reason takes the place of the
 * preview rather than being hidden behind the button's tooltip.
 */

import { useState } from "react";
import dynamic from "next/dynamic";
import { buildCurlCommand } from "@/lib/curl";
import { MASK } from "@/lib/redact";
import type { BuildResult } from "@/lib/explorer/request";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { JsonBlock } from "@/components/ui/json-view";
import { SectionLabel } from "@/components/ui/section-label";
import { MethodChip } from "@/components/dashboard/explorer/operation-picker";

/**
 * Loaded when "Show code" is first pressed: the SDK operation model it renders
 * from is 29 kB gzipped, and the preview is on screen for every operation.
 */
const GeneratedCode = dynamic(
  () =>
    import("@/components/dashboard/generated-code").then(
      (mod) => mod.GeneratedCode,
    ),
  {
    loading: () => (
      <p role="status" className="text-xs text-zinc-400">
        Loading the generated code…
      </p>
    ),
  },
);

/**
 * The origin the proxy path hangs off, the way the API Requests inspector
 * resolves it. `window` is absent during the server render pass, so the
 * dev-port fallback is what a server render would produce — but nothing
 * renders this then: the pane exists only once an operation's detail has been
 * loaded from the client, which cannot happen before hydration. So the
 * fallback never reaches the user and never differs between the two passes.
 */
function proxyOrigin(): string {
  return typeof window !== "undefined"
    ? window.location.origin
    : "http://localhost:2999";
}

/** What the proxy adds to every call, shown so the request is not a mystery. */
const AUTHORIZATION_PREVIEW = `Bearer ${MASK}`;

export function RequestPreview({ build }: { build: BuildResult }) {
  const [showCode, setShowCode] = useState(false);
  if (!build.ok) {
    return (
      <section
        aria-labelledby="explorer-preview-title"
        className="rounded-lg border border-zinc-800 bg-zinc-900"
      >
        <div className="border-b border-zinc-800 px-5 py-3">
          <SectionLabel as="h2" id="explorer-preview-title">
            Request
          </SectionLabel>
        </div>
        <p role="status" className="px-5 py-4 text-sm text-amber-400">
          {build.error} Nothing is sent until that is fixed.
        </p>
      </section>
    );
  }

  const { request } = build;
  const url = `${proxyOrigin()}/api/paypal${request.path}`;
  // Authorization first, because that is the order the proxy sends them in and
  // the mask is the line that needs the explanation underneath.
  const headers: Record<string, string> = {
    Authorization: AUTHORIZATION_PREVIEW,
    ...request.headers,
  };
  const curl = buildCurlCommand({
    method: request.method,
    url,
    headers,
    ...(request.body === undefined ? {} : { body: request.body }),
  });
  const headerLines = Object.entries(headers)
    .map(([name, value]) => `${name}: ${value}`)
    .join("\n");

  return (
    <section
      aria-labelledby="explorer-preview-title"
      className="rounded-lg border border-zinc-800 bg-zinc-900"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-5 py-3">
        <SectionLabel as="h2" id="explorer-preview-title">
          Request
        </SectionLabel>
        <div className="flex items-center gap-2">
          <Button
            onClick={() => setShowCode((open) => !open)}
            aria-expanded={showCode}
            aria-controls="explorer-generated-code"
          >
            {showCode ? "Hide code" : "Show code"}
          </Button>
          <CopyButton text={curl} label="Copy as curl" />
        </div>
      </div>

      <div className="flex flex-col gap-3 p-5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <MethodChip method={request.method} />
          <span className="min-w-0 break-all font-mono text-xs text-zinc-300">
            {url}
          </span>
        </div>

        <div>
          <SectionLabel as="h3" className="text-[10px]">
            Headers
          </SectionLabel>
          <pre
            tabIndex={0}
            className="mt-1 overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-400"
          >
            {headerLines}
          </pre>
          <p className="mt-1 text-xs text-zinc-400">
            PayPal Emulator mints the bearer token for every call, so the value
            above is a mask and no credential is in your browser. Content-Type
            is set when there is a body.
          </p>
        </div>

        <div>
          <SectionLabel as="h3" className="text-[10px]">
            Body
          </SectionLabel>
          {request.body ? (
            <JsonBlock
              text={request.body}
              label="Request body"
              className="mt-1 max-h-64 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs"
            />
          ) : (
            <p className="mt-1 rounded-lg border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs text-zinc-400">
              This operation sends no body.
            </p>
          )}
        </div>

        {showCode && (
          <div id="explorer-generated-code">
            <SectionLabel as="h3" className="text-[10px]">
              Code
            </SectionLabel>
            <div className="mt-1">
              <GeneratedCode
                request={request}
                curl={curl}
                idPrefix="explorer-code"
              />
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
