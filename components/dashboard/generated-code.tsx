"use client";

/**
 * A request written as code: TypeScript against the official PayPal Server
 * SDK, and cURL against PayPal Emulator's proxy (#362).
 *
 * One component for the two places a request is on screen, the API
 * Explorer's preview and an expanded row on API Requests, so the snippets,
 * the package and version they assume, and the explanation of where each one
 * sends the call are worded once. What the code SAYS comes from
 * `lib/sdk-code`; this file only lays it out.
 *
 * Callers load it with `next/dynamic` behind a "Show code" button: the
 * operation model it renders from is 29 kB gzipped and most visits to either
 * page never ask for code.
 */

import { useState } from "react";
import {
  generateSdkCode,
  SDK_PACKAGE,
  SDK_VERSION,
  type CodeRequest,
} from "@/lib/sdk-code";
import { SDK_CLIENT_FILE } from "@/lib/sdk-code/setup";
import { sdkClient } from "@/components/dashboard/connect-snippets";
import { Button } from "@/components/ui/button";
import { SnippetCard } from "@/components/ui/snippet-card";
import { onTabKeyDown } from "@/components/ui/tab-keys";

const VIEWS = ["sdk", "curl"] as const;
type View = (typeof VIEWS)[number];

const VIEW_LABEL: Record<View, string> = {
  sdk: "TypeScript SDK",
  curl: "cURL",
};

export function GeneratedCode({
  request,
  curl,
  idPrefix,
}: {
  request: CodeRequest;
  /** The caller's cURL command, already pointed at PayPal Emulator's proxy. */
  curl: string;
  /** Unique per instance, for the tab and panel ids. */
  idPrefix: string;
}) {
  const [view, setView] = useState<View>("sdk");
  const sdk = generateSdkCode(request);
  const curlCard = (
    <SnippetCard
      code={curl}
      label="Terminal"
      lang="bash"
      copyAriaLabel="Copy the cURL command"
    />
  );

  return (
    <div className="flex flex-col gap-3">
      <div
        role="tablist"
        aria-label="Code for this request"
        onKeyDown={onTabKeyDown}
        className="flex w-fit gap-1 rounded-lg border border-zinc-800 bg-zinc-950 p-1"
      >
        {VIEWS.map((option) => (
          <Button
            key={option}
            role="tab"
            id={`${idPrefix}-tab-${option}`}
            aria-selected={view === option}
            aria-controls={`${idPrefix}-panel-${option}`}
            tabIndex={view === option ? 0 : -1}
            variant="ghost"
            size="none"
            onClick={() => setView(option)}
            className={`rounded-md border px-3 py-1.5 text-xs font-medium ${
              view === option
                ? "border-zinc-600 bg-zinc-800 text-zinc-50 hover:text-zinc-50"
                : "border-transparent hover:text-zinc-300"
            }`}
          >
            {VIEW_LABEL[option]}
          </Button>
        ))}
      </div>

      {view === "sdk" && (
        <div
          role="tabpanel"
          id={`${idPrefix}-panel-sdk`}
          aria-labelledby={`${idPrefix}-tab-sdk`}
          className="flex flex-col gap-3"
        >
          {sdk.ok ? (
            <>
              <p className="text-xs text-zinc-400">
                <code className="font-mono text-zinc-300">{sdk.call}</code> from{" "}
                <code className="font-mono text-zinc-300">
                  {SDK_PACKAGE}@{SDK_VERSION}
                </code>
                , for TypeScript 5 in a Next.js app: the ES2022 library, Node
                types and bundler module resolution. It calls PayPal&apos;s
                sandbox directly. The SDK has no setting for any other host, so
                this call does not go through PayPal Emulator and is not
                recorded here.
              </p>
              <SnippetCard
                code={sdkClient}
                label={`${SDK_CLIENT_FILE} (once per app)`}
                copyAriaLabel={`Copy ${SDK_CLIENT_FILE}`}
              />
              <SnippetCard
                code={sdk.code}
                label={sdk.file}
                copyAriaLabel={`Copy ${sdk.file}`}
              />
            </>
          ) : (
            <>
              <p className="text-xs text-amber-400">
                No SDK code for this request. {sdk.reason} The cURL command
                below sends it as it stands.
              </p>
              {curlCard}
            </>
          )}
        </div>
      )}

      {view === "curl" && (
        <div
          role="tabpanel"
          id={`${idPrefix}-panel-curl`}
          aria-labelledby={`${idPrefix}-tab-curl`}
          className="flex flex-col gap-3"
        >
          <p className="text-xs text-zinc-400">
            Sends the call through PayPal Emulator&apos;s proxy, which forwards
            it to the current API target and records it on API Requests. PayPal
            Emulator holds only a mask of the credential, so the command reads
            it from your shell: PAYPAL_ACCESS_TOKEN for a bearer call, or
            PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET for a token exchange.
          </p>
          {curlCard}
        </div>
      )}
    </div>
  );
}
