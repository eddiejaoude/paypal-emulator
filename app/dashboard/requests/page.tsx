import { ButtonLink } from "@/components/ui/button";
import {
  getApiLogPage,
  getApiLogs,
  getResourceRefsForLogs,
  type ApiLogEntry,
  type ApiLogFilter,
} from "@/lib/api-log-store";
import { getMode } from "@/lib/env";
import {
  PAYMENT_RECORD_KINDS,
  RESOURCE_KIND_LABELS,
  type ResourceKind,
} from "@/lib/request-correlation";
import { CopyButton } from "@/components/ui/copy-button";
import { RequestsClient } from "@/components/dashboard/requests-client";
import { SeenMarker } from "@/components/dashboard/seen-marker";
import pkg from "@/package.json";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";
import { Card } from "@/components/ui/card";

export const metadata: Metadata = { title: navLabel("requests") };

/** Rows per page while the list is filtered to one id. */
const FILTERED_PAGE_SIZE = 20;

/** Rows shown unfiltered, as the footer says. */
const RECENT_LIMIT = 100;

/**
 * API Requests — everything recorded by the /api/paypal proxy: what your
 * app actually sent, what came back, how long it took, and PayPal's
 * debug_id when things fail.
 *
 * Two filters narrow it to one id, each backed by an index and paginated in
 * SQL (lib/api-log-store.ts):
 *
 *   ?resource=<id>   the calls that named a PayPal resource, which is how a
 *                    payment timeline links back to the calls that produced
 *                    it (issue #283 item 14);
 *   ?requestId=<id>  the calls that carried one PayPal-Request-Id, which is
 *                    an attempt and its retries.
 *
 * Visiting is what clears the rail's unseen count for this page:
 * <SeenMarker surface="requests" /> moves the watermark, because a render
 * may not write.
 */
export default async function RequestsPage({
  searchParams,
}: {
  searchParams: Promise<{
    resource?: string;
    requestId?: string;
    page?: string;
  }>;
}) {
  const params = await searchParams;
  const resource = params.resource?.trim();
  const requestId = params.requestId?.trim();
  // An empty `?resource=` is not a filter on the empty string, which would
  // match nothing and then say so as though a real id had come up dry.
  // `resource` wins when both are present: one list answers one question.
  const filter: ApiLogFilter | null = resource
    ? { by: "resource", value: resource }
    : requestId
      ? { by: "requestId", value: requestId }
      : null;
  const page = Math.max(1, parseInt(params.page ?? "1", 10) || 1);

  const [{ logs, total }, mode] = await Promise.all([
    filter
      ? getApiLogPage(filter, {
          limit: FILTERED_PAGE_SIZE,
          offset: (page - 1) * FILTERED_PAGE_SIZE,
        })
      : recentLogs(),
    getMode(),
  ]);
  const refs = await getResourceRefsForLogs(logs.map((log) => log.id));

  // What the filtered id IS, taken from the rows that named it rather than
  // guessed from the id's shape. Absent when nothing matched, which is the
  // only honest answer then.
  const filteredKind: ResourceKind | undefined =
    filter?.by === "resource"
      ? Object.values(refs)
          .flat()
          .find((ref) => ref.id === filter.value)?.kind
      : undefined;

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

      {filter && (
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-semibold text-zinc-100">
                {filter.by === "resource"
                  ? "Calls that named one resource"
                  : "Calls that carried one request id"}
              </p>
              <p className="mt-0.5 text-xs text-zinc-400">
                {filter.by === "resource" ? (
                  <>
                    {filteredKind
                      ? `${RESOURCE_KIND_LABELS[filteredKind]} `
                      : "Resource "}
                    <span className="font-mono break-all text-zinc-300">
                      {filter.value}
                    </span>
                    , named in the path or the response body of{" "}
                    {total === 1 ? "1 call" : `${total} calls`}. Nothing here is
                    matched by amount or by time.
                  </>
                ) : (
                  <>
                    <span className="font-mono break-all text-zinc-300">
                      PayPal-Request-Id: {filter.value}
                    </span>
                    , sent with {total === 1 ? "1 call" : `${total} calls`}.
                    More than one means an attempt and its retries.
                  </>
                )}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {filter.by === "resource" &&
                filteredKind &&
                PAYMENT_RECORD_KINDS.includes(filteredKind) && (
                  <ButtonLink
                    href={`/dashboard/payments/${encodeURIComponent(filter.value)}`}
                    variant="link"
                    className="text-xs text-blue-400 hover:text-blue-300"
                  >
                    Open this payment&apos;s timeline
                  </ButtonLink>
                )}
              <ButtonLink
                href="/dashboard/requests"
                variant="link"
                className="text-xs text-blue-400 hover:text-blue-300"
              >
                Show all requests
              </ButtonLink>
            </div>
          </div>
        </Card>
      )}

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

      <RequestsClient
        logs={logs}
        version={pkg.version}
        resourceRefs={refs}
        filter={filter}
        page={page}
        pageSize={FILTERED_PAGE_SIZE}
        total={total}
      />
    </div>
  );
}

/**
 * The unfiltered list: the newest rows, with no count query behind them.
 * `total` is the number on screen, because the footer's claim there is "newest
 * 100 shown" and not a page of anything.
 */
async function recentLogs(): Promise<{ logs: ApiLogEntry[]; total: number }> {
  const logs = await getApiLogs(RECENT_LIMIT);
  return { logs, total: logs.length };
}
