import { ButtonLink } from "@/components/ui/button";
import {
  ERROR_INBOX_WINDOW,
  getApiLogPage,
  getApiLogs,
  getErrorGroup,
  getResourceRefsForLogs,
  resourceKindsForId,
  type ApiLogEntry,
  type ApiLogFilter,
} from "@/lib/api-log-store";
import { healthFilterLabel, parseHealthFilter } from "@/lib/health-history";
import { fmtIsoLondon } from "@/lib/format";
import {
  ERROR_INBOX_HREF,
  errorGroupOutcome,
  FAILURE_CLASS_LABELS,
  isErrorGroupId,
} from "@/lib/error-groups";
import { getMode } from "@/lib/env";
import {
  COMPARE_WITH_EMULATOR_HREF,
  isPaymentRecordKind,
  isResourceKind,
  NO_TIMELINE_FOR_ID,
  PAYMENT_SEARCH_LABEL,
  paymentSearchHref,
  resourceRefKey,
  RESOURCE_KIND_LABELS,
  type PaymentRecordRef,
  type ResourceKind,
} from "@/lib/request-correlation";
import { resolveTimelineRowKeys } from "@/lib/paypal";
import { CopyButton } from "@/components/ui/copy-button";
import { RequestsClient } from "@/components/dashboard/requests-client";
import { SeenMarker } from "@/components/dashboard/seen-marker";
import pkg from "@/package.json";
import { firstParam } from "@/lib/search-params";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";
import { Card } from "@/components/ui/card";

export const metadata: Metadata = { title: navLabel("requests") };

/** Rows per page while the list is filtered to one id. */
const FILTERED_PAGE_SIZE = 20;

/** Rows shown unfiltered, as the footer says. */
const RECENT_LIMIT = 100;

/**
 * The page number a URL asks for, clamped to one SQLite can offset by.
 *
 * `?page=99999999999999999999` parsed to 1e20, became an offset no integer
 * column can hold, and failed with SQLITE_MISMATCH, shown to the developer
 * as a data problem (found in review). Anything that is not a safe positive
 * integer is page 1, and the ceiling is far past the log table's own cap of
 * 500 rows, so a real page is never refused: the pager already says when the
 * page asked for does not exist.
 */
const MAX_PAGE = 1_000_000;
function pageParam(value: string | string[] | undefined): number {
  const parsed = Number.parseInt(firstParam(value) ?? "1", 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  // A number too large to be safe is still a number the developer typed, so
  // it lands on the ceiling and gets the pager's "that page does not exist"
  // rather than silently becoming page 1, which reads as the filter having
  // been ignored.
  return Math.min(parsed, MAX_PAGE);
}

/**
 * API Requests — everything recorded by the /api/paypal proxy: what your
 * app actually sent, what came back, how long it took, and PayPal's
 * debug_id when things fail.
 *
 * Five filters narrow it (lib/api-log-store.ts). The first three name one id
 * and are each backed by an index and paginated in SQL:
 *
 *   ?resource=<id>   the calls that named a PayPal resource, which is how a
 *                    payment timeline links back to the calls that produced
 *                    it (issue #283 item 14);
 *   ?requestId=<id>  the calls that carried one PayPal-Request-Id, which is
 *                    an attempt and its retries;
 *   ?log=<id>        one recorded call by Studio's own row id, which is how
 *                    a workflow run links each step to its call (#361).
 *
 * The other two are neither:
 *
 *   ?errorGroup=<h>  the calls one recurring-error group counted (#355),
 *                    which is how the inbox links to its raw evidence. The
 *                    handle is a hash of the group's key, not an id a call
 *                    carries, so no index answers it: the group is resolved
 *                    from the in-memory inbox (bounded by
 *                    ERROR_INBOX_WINDOW, cached per request) and its member
 *                    ids are paged in JS;
 *   ?health=api:<outcome>&from=<iso>&to=<iso>
 *                    the retained calls behind one count on the Health page
 *                    (#353): a created_at range, classified in JS by the
 *                    rule the count used (lib/health-history.ts).
 *
 * Visiting is what clears the rail's unseen count for this page:
 * <SeenMarker surface="requests" /> moves the watermark, because a render
 * may not write.
 */
export default async function RequestsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const resource = firstParam(params.resource);
  const requestId = firstParam(params.requestId);
  const logId = firstParam(params.log);
  // The kind a timeline linked here with. An id string is only unique within
  // a kind, so a timeline names both and gets exactly its own calls; a
  // developer who typed `?resource=` alone gets every kind that id was named
  // as, and the header below says which. An unrecognised kind is ignored
  // rather than trusted: it arrived in a URL.
  const kindParam = firstParam(params.kind);
  const kind: ResourceKind | undefined =
    kindParam && isResourceKind(kindParam) ? kindParam : undefined;
  // An empty `?resource=` is not a filter on the empty string, which would
  // match nothing and then say so as though a real id had come up dry.
  // `resource` wins when both are present: one list answers one question.
  // An error group handle that is not the inbox's shape is ignored rather
  // than looked up, the same as an unknown kind.
  const errorGroup = firstParam(params.errorGroup);
  // A count on the Health page links here with its outcome and window
  // (#353). Only an API outcome is this page's to answer; a webhook one is
  // the Webhooks page's, and is ignored here like any malformed filter.
  const health = parseHealthFilter({
    health: firstParam(params.health),
    from: firstParam(params.from),
    to: firstParam(params.to),
  });
  const filter: ApiLogFilter | null = resource
    ? { by: "resource", value: resource, ...(kind ? { kind } : {}) }
    : requestId
      ? { by: "requestId", value: requestId }
      : logId
        ? { by: "log", value: logId }
        : errorGroup && isErrorGroupId(errorGroup)
          ? { by: "errorGroup", value: errorGroup }
          : health?.metric === "api"
            ? { by: "health", outcome: health.outcome, range: health.range }
            : null;
  const page = pageParam(params.page);

  const [{ logs, total }, mode] = await Promise.all([
    filter
      ? getApiLogPage(filter, {
          limit: FILTERED_PAGE_SIZE,
          offset: (page - 1) * FILTERED_PAGE_SIZE,
        })
      : recentLogs(),
    getMode(),
  ]);
  // Every kind this id has been named as, asked of the whole table rather
  // than read off the rows on screen: an id with 24 calls said one kind on
  // page 1 and two on page 2, and offered a timeline link on the page where
  // the second kind did not appear (found in review). Usually one. Two means
  // the id is an Orders v2 id AND a Transaction Search transaction id, which
  // PayPal allows and Studio keeps apart: the header then names both and
  // offers no timeline link, because there are two timelines and picking one
  // would be the merge issues #283 and #356 forbid. Empty when nothing
  // matched, which is the only honest answer then.
  const [refs, filteredKinds, group] = await Promise.all([
    getResourceRefsForLogs(logs.map((log) => log.id)),
    filter?.by === "resource"
      ? resourceKindsForId(filter.value, kind)
      : Promise.resolve<ResourceKind[]>([]),
    filter?.by === "errorGroup"
      ? getErrorGroup(filter.value)
      : Promise.resolve(undefined),
  ]);
  const filteredKind: ResourceKind | undefined =
    filteredKinds.length === 1 ? filteredKinds[0] : undefined;

  // Where each timeline link goes. A link cannot carry the PayPal id: the
  // route resolves it through getPaymentById, which answers on `row_key`
  // first, so a `?kind=transaction` view whose id is ALSO an Orders v2 id
  // linked to the order (issue #384). The row key for the kind is resolved
  // here instead, in one round trip per kind for every link on the page —
  // the header's and every ref in every Correlation panel.
  //
  // A third read rather than a fourth entry in the wave above, because its
  // input IS that wave's output: the refs every panel link resolves come
  // from getResourceRefsForLogs. Hoisting the header's own pair alone (both
  // kinds, since `filteredKind` is not known yet) would leave the panel's
  // batch exactly where it is, so the page would still make three reads and
  // one of them would resolve a kind no link asks for (review of #384).
  const headerRef: PaymentRecordRef[] =
    filter?.by === "resource" &&
    filteredKind &&
    isPaymentRecordKind(filteredKind)
      ? [{ id: filter.value, kind: filteredKind }]
      : [];
  const timelineRowKeys = await resolveTimelineRowKeys([
    ...Object.values(refs)
      .flat()
      .flatMap((ref) =>
        isPaymentRecordKind(ref.kind) ? [{ id: ref.id, kind: ref.kind }] : [],
      ),
    ...headerRef,
  ]);
  // The row key the header's link opens, or undefined where this id names no
  // single record of its kind: never synced, since removed, or one
  // transaction_id covering several reporting rows. The page then says why
  // rather than offering a link that lies.
  const headerRowKey = headerRef[0]
    ? timelineRowKeys[resourceRefKey(headerRef[0].kind, headerRef[0].id)]
    : undefined;

  const envSnippet = "PAYPAL_API_BASE=http://localhost:2999/api/paypal";

  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8">
      <SeenMarker surface="requests" />

      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">API Requests</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Every call your app makes through Studio&apos;s recording proxy:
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
        {!filter && (
          <p className="mt-1 text-sm text-zinc-400">
            Seeing the same failure again and again?{" "}
            <ButtonLink
              href={ERROR_INBOX_HREF}
              variant="link"
              className="text-blue-400 hover:text-blue-300"
            >
              Group recurring errors
            </ButtonLink>
          </p>
        )}
        {/* The comparison reads both environments' files whatever mode this
            page is in, so it is offered either way (#358). */}
        {!filter && (
          <p className="mt-1 text-sm text-zinc-400">
            Seeing different behavior offline and in the sandbox?{" "}
            <ButtonLink
              href={COMPARE_WITH_EMULATOR_HREF}
              variant="link"
              className="text-blue-400 hover:text-blue-300"
            >
              Compare sandbox answers with the emulator
            </ButtonLink>
          </p>
        )}
      </div>

      {filter && (
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-semibold text-zinc-100">
                {filter.by === "resource"
                  ? "Calls that named one resource"
                  : filter.by === "requestId"
                    ? "Calls that carried one request id"
                    : filter.by === "log"
                      ? "One recorded call"
                      : filter.by === "health"
                        ? "Calls behind one health count"
                        : "Calls in one error group"}
              </p>
              <p className="mt-0.5 text-xs text-zinc-400">
                {filter.by === "resource" ? (
                  <>
                    {filteredKinds.length > 0
                      ? `${filteredKinds
                          .map((each) => RESOURCE_KIND_LABELS[each])
                          .join(" and ")} `
                      : "Resource "}
                    <span className="font-mono break-all text-zinc-300">
                      {filter.value}
                    </span>
                    , named in the path or the response body of{" "}
                    {total === 1 ? "1 call" : `${total} calls`}. Nothing here is
                    matched by amount or by time.
                    {filteredKinds.length > 1 &&
                      " This id names more than one resource, so it has a timeline each: open the one you mean from the call that named it."}
                    {headerRef.length > 0 &&
                      !headerRowKey &&
                      ` ${NO_TIMELINE_FOR_ID}`}
                  </>
                ) : filter.by === "requestId" ? (
                  <>
                    <span className="font-mono break-all text-zinc-300">
                      PayPal-Request-Id: {filter.value}
                    </span>
                    , sent with {total === 1 ? "1 call" : `${total} calls`}.
                    More than one means an attempt and its retries.
                  </>
                ) : filter.by === "log" ? (
                  <>
                    <span className="font-mono break-all text-zinc-300">
                      {filter.value}
                    </span>
                    {total === 1
                      ? ", as the proxy recorded it."
                      : ", which is no longer recorded: the log keeps the newest 500 calls."}
                  </>
                ) : filter.by === "health" ? (
                  <>
                    {healthFilterLabel({
                      metric: "api",
                      outcome: filter.outcome,
                      range: filter.range,
                    })}
                    , recorded by the proxy between{" "}
                    {fmtIsoLondon(filter.range.from)} and{" "}
                    {fmtIsoLondon(filter.range.to)} (Europe/London):{" "}
                    {total === 1 ? "1 call" : `${total} calls`}, newest first.
                    Studio keeps the newest {ERROR_INBOX_WINDOW} calls, so the
                    Health page can count more than are listed here.
                  </>
                ) : group ? (
                  <>
                    {FAILURE_CLASS_LABELS[group.failureClass]}.{" "}
                    <span className="font-mono break-all text-zinc-300">
                      {group.method} {group.endpoint}
                    </span>{" "}
                    on the {group.target}: {errorGroupOutcome(group)}.{" "}
                    {total === 1 ? "1 call" : `${total} calls`}, newest first.
                  </>
                ) : (
                  "This error group has no calls in the newest recorded requests. It aged out of the retained window, or the link is from another Studio."
                )}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {headerRowKey && (
                <ButtonLink
                  href={`/dashboard/payments/${encodeURIComponent(headerRowKey)}`}
                  variant="link"
                  className="text-xs text-blue-400 hover:text-blue-300"
                >
                  Open this payment&apos;s timeline
                </ButtonLink>
              )}
              {/* The way out, where no timeline link can be built: the
                  Payments page filtered to this id lists every row that
                  answers to it, which is where a transaction_id covering
                  several reporting rows was resolved by hand before. */}
              {headerRef[0] && !headerRowKey && (
                <ButtonLink
                  href={paymentSearchHref(headerRef[0].id)}
                  variant="link"
                  className="text-xs text-blue-400 hover:text-blue-300"
                >
                  {PAYMENT_SEARCH_LABEL}
                </ButtonLink>
              )}
              {filter.by === "errorGroup" && (
                <ButtonLink
                  href={ERROR_INBOX_HREF}
                  variant="link"
                  className="text-xs text-blue-400 hover:text-blue-300"
                >
                  Back to recurring errors
                </ButtonLink>
              )}
              {filter.by === "health" && (
                <ButtonLink
                  href="/dashboard/health"
                  variant="link"
                  className="text-xs text-blue-400 hover:text-blue-300"
                >
                  Back to health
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
              One base URL for every mode: offline it hits the emulator, with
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
        timelineRowKeys={timelineRowKeys}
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
