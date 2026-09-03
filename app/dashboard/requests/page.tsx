import { getApiLogs } from "@/lib/api-log-store";
import { getMode } from "@/lib/env";
import { CopyButton } from "@/components/ui/copy-button";
import { RequestsClient } from "@/components/dashboard/requests-client";

/**
 * API Requests — everything recorded by the /api/paypal proxy: what your
 * app actually sent, what came back, how long it took, and PayPal's
 * debug_id when things fail.
 */
export default async function RequestsPage() {
  const [logs, mode] = await Promise.all([getApiLogs(100), getMode()]);

  const envSnippet = "PAYPAL_API_BASE=http://localhost:2999/api/paypal";

  return (
    <div className="flex flex-col gap-6 p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">API Requests</h1>
        <p className="mt-1 text-sm text-zinc-500">
          Every call your app makes through Studio&apos;s recording proxy —
          currently forwarding to{" "}
          <span
            className={
              mode === "live"
                ? "font-mono text-red-400"
                : mode === "offline"
                  ? "font-mono text-violet-400"
                  : "font-mono text-green-400"
            }
          >
            {mode === "offline" ? "the emulator" : `PayPal ${mode}`}
          </span>
          .
        </p>
      </div>

      {/* Setup callout */}
      <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-zinc-100">
              Point your app at the proxy
            </p>
            <p className="mt-0.5 text-xs text-zinc-500">
              One base URL for every mode — offline it hits the emulator, with
              credentials it forwards to real PayPal. Requests are recorded
              either way; Authorization values are never stored.
            </p>
          </div>
          <div className="flex items-center gap-2 rounded border border-zinc-700 bg-zinc-950 px-3 py-2">
            <code className="font-mono text-xs text-zinc-300">
              {envSnippet}
            </code>
            <CopyButton text={envSnippet} label="Copy" size="md" />
          </div>
        </div>
      </div>

      <RequestsClient logs={logs} />
    </div>
  );
}
