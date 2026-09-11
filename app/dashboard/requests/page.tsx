import { getApiLogs } from "@/lib/api-log-store";
import { getMode } from "@/lib/env";
import { CopyButton } from "@/components/ui/copy-button";
import { RequestsClient } from "@/components/dashboard/requests-client";
import { SeenMarker } from "@/components/dashboard/seen-marker";
import pkg from "@/package.json";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";
import { Card } from "@/components/ui/card";

export const metadata: Metadata = { title: navLabel("requests") };

/**
 * API Requests — everything recorded by the /api/paypal proxy: what your
 * app actually sent, what came back, how long it took, and PayPal's
 * debug_id when things fail.
 *
 * Visiting is what clears the rail's unseen count for this page:
 * <SeenMarker surface="requests" /> moves the watermark, because a render
 * may not write.
 */
export default async function RequestsPage() {
  const [logs, mode] = await Promise.all([getApiLogs(100), getMode()]);

  const envSnippet = "PAYPAL_API_BASE=http://localhost:2999/api/paypal";

  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8">
      <SeenMarker surface="requests" />

      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">API Requests</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Every call your app makes through Studio&apos;s recording proxy —
          currently forwarding to{" "}
          <span
            className={
              mode === "offline"
                ? "font-mono text-violet-400"
                : "font-mono text-green-400"
            }
          >
            {mode === "offline" ? "the emulator" : `PayPal ${mode}`}
          </span>
          .
        </p>
        {/* What the Duration column is, where it is read. The clock in the
            proxy route wraps the forward and nothing else, so Studio's own
            writes are outside it: that is the right figure for judging
            PayPal, and a number whose scope is unstated is one a developer
            cannot use (#339). Zero is its own answer, and a real one: a
            cassette replay, a strict-replay miss, a refused body and a poll
            relay's own signature check are all answered by Studio with no
            call to make. */}
        <p className="mt-1 text-sm text-zinc-400">
          Duration is the round trip to that target, and zero when Studio
          answered the call itself: a cassette, a refusal, or a signature it
          verified on its own. Studio&apos;s own recording is not counted in it.
        </p>
      </div>

      {/* Setup callout */}
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-zinc-100">
              Point your app at the proxy
            </p>
            <p className="mt-0.5 text-xs text-zinc-400">
              One base URL for every mode — offline it hits the emulator, with
              credentials it forwards to real PayPal. Requests are recorded
              either way; Authorization values are never stored.
            </p>
          </div>
          {/* min-w-0 + break-all: the env line is 48 characters and would
              otherwise hold this box at its max-content width, pushing the
              callout past a 390px viewport. */}
          <div className="flex min-w-0 items-center gap-2 rounded border border-zinc-700 bg-zinc-950 px-3 py-2">
            <code className="font-mono text-xs break-all text-zinc-300">
              {envSnippet}
            </code>
            <CopyButton text={envSnippet} label="Copy" size="md" />
          </div>
        </div>
      </Card>

      <RequestsClient logs={logs} version={pkg.version} />
    </div>
  );
}
