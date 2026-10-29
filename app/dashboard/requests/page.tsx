import { ButtonLink } from "@/components/ui/button";
import {
  ERROR_INBOX_WINDOW,
  getApiLogPage,
  getErrorGroup,
  getResourceRefsForLogs,
  hasDeveloperProxyCall,
  resourceKindsForId,
} from "@/lib/api-log-store";
import {
  apiHealthFilter,
  apiLogFilterHref,
  hasApiLogFilter,
  healthCountLabel,
  idLookup,
  isIdOnlyFilter,
  parseApiLogFilter,
  REQUESTS_PATH,
  withoutIdFilters,
  type ApiLogFilter,
  type ApiLogFilterKey,
} from "@/lib/request-filters";
import { getSavedRequestViews } from "@/lib/request-view-store";
import {
  ERROR_INBOX_HREF,
  errorGroupOutcome,
  FAILURE_CLASS_LABELS,
  type ErrorGroup,
} from "@/lib/error-groups";
import { getMode, getProxyBaseUrl } from "@/lib/env";
import {
  COMPARE_WITH_EMULATOR_HREF,
  isPaymentRecordKind,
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
import { Explanation } from "@/components/ui/explanation";
import { IconChevron } from "@/components/ui/icons";
import { RequestsClient } from "@/components/dashboard/requests-client";
import { RequestsFilter } from "@/components/dashboard/requests-filter";
import { SeenMarker } from "@/components/dashboard/seen-marker";
import pkg from "@/package.json";
import { firstParam } from "@/lib/search-params";
import { CredentialTargetHint } from "@/components/dashboard/credential-target-hint";
import { credentialHintForRender } from "@/lib/credential-hint";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";
import { Card, CARD } from "@/components/ui/card";
import { cn } from "@/lib/cn";

export const metadata: Metadata = { title: navLabel("requests") };

/** Rows per page while the list is filtered. */
const FILTERED_PAGE_SIZE = 20;

/**
 * Rows per page unfiltered: the newest first, a page at a time through every
 * call PayPal Emulator keeps (MAX_LOGS, 500), so call 101 is one Next away
 * rather than reachable only through a filter that happens to match it.
 */
const UNFILTERED_PAGE_SIZE = 100;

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
 * Every filter lives in the URL (lib/request-filters.ts says which keys
 * exist) and is answered in SQL over every retained call, one page at a
 * time (getApiLogPage in lib/api-log-store.ts). Five of them are how other
 * pages link here, and the header card describes whichever one is present.
 * The first three name one id carried by a call and are answered by an
 * index:
 *
 *   ?resource=<id>   the calls that named a PayPal resource, which is how a
 *                    payment timeline links back to the calls that produced
 *                    it (issue #283 item 14);
 *   ?requestId=<id>  the calls that carried one PayPal-Request-Id, which is
 *                    an attempt and its retries;
 *   ?log=<id>        one recorded call by PayPal Emulator's own row id, which is how
 *                    a workflow run links each step to its call (#361).
 *
 * The other two name a set that is resolved to primary keys first:
 *
 *   ?errorGroup=<h>  the calls one recurring-error group counted (#355),
 *                    which is how the inbox links to its raw evidence. The
 *                    handle is a hash of the group's key, not an id a call
 *                    carries, so no index answers it: the group is resolved
 *                    from the in-memory inbox (bounded by
 *                    ERROR_INBOX_WINDOW, cached per request) and its member
 *                    ids enter the query as primary keys;
 *   ?health=api:<outcome>&from=<iso>&to=<iso>
 *                    the retained calls behind one count on the Health page
 *                    (#353): a created_at range, classified in JS by the
 *                    rule the count used (lib/health-history.ts), whose ids
 *                    enter the query the same way.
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
  // The kind a timeline linked here with rides in `filter.kind`: an id string
  // is only unique within a kind, so a timeline names both and gets exactly
  // its own calls, while a developer who typed `?resource=` alone gets every
  // kind that id was named as, and the header below says which. Every other
  // filter composes with it (ANDed), so a resource and a request id together
  // are the calls that match both: the header names the resource and the
  // request id is a chip, so both are on screen and each can be removed.
  const filter: ApiLogFilter = parseApiLogFilter(params);
  const filtered = hasApiLogFilter(filter);
  const lookup = idLookup(filter);
  const page = pageParam(params.page);
  const pageSize = filtered ? FILTERED_PAGE_SIZE : UNFILTERED_PAGE_SIZE;

  // An empty filter is an empty WHERE clause (filterWhere in
  // lib/api-log-store.ts), so the unfiltered list pages through the same
  // query and count as a filtered one.
  const [{ logs, total }, mode, savedViews, developerCall, credentialHint] =
    await Promise.all([
      getApiLogPage(filter, {
        limit: pageSize,
        offset: (page - 1) * pageSize,
      }),
      getMode(),
      getSavedRequestViews(),
      // Whether the developer's own app has called the proxy, the Overview's
      // Connect your app tick (#1027): seeded samples, the credential test
      // and calls PayPal Emulator sent itself are left out. Until it has, the
      // setup card is the page's first instruction; after, it folds away
      // (#1231).
      hasDeveloperProxyCall(),
      credentialHintForRender(),
    ]);
  // Every kind this id has been named as, asked of the whole table rather
  // than read off the rows on screen: an id with 24 calls said one kind on
  // page 1 and two on page 2, and offered a timeline link on the page where
  // the second kind did not appear (found in review). Usually one. Two means
  // the id is an Orders v2 id AND a Transaction Search transaction id, which
  // PayPal allows and PayPal Emulator keeps apart: the header then names both and
  // offers no timeline link, because there are two timelines and picking one
  // would be the merge issues #283 and #356 forbid. Empty when nothing
  // matched, which is the only honest answer then.
  const [refs, filteredKinds, group] = await Promise.all([
    getResourceRefsForLogs(logs.map((log) => log.id)),
    filter.resource
      ? resourceKindsForId(filter.resource, filter.kind)
      : Promise.resolve<ResourceKind[]>([]),
    // Whenever a group is filtered on, not only when it is the header: as a
    // chip beside an id it still needs the failure it stands for, because
    // its handle is a hash nobody can read (review of #354). getErrorInbox is
    // request-cached, so getApiLogPage's read already paid for this one.
    filter.errorGroup
      ? getErrorGroup(filter.errorGroup)
      : Promise.resolve(undefined),
  ]);
  const health = apiHealthFilter(filter);
  // What the chip row says where the URL alone cannot: the group's failure,
  // or its handle when the group is gone and there is nothing else to say.
  const chipValues: Partial<Record<ApiLogFilterKey, string>> = group
    ? { errorGroup: errorGroupDescription(group) }
    : {};
  const filteredKind: ResourceKind | undefined =
    filteredKinds.length === 1 ? filteredKinds[0] : undefined;
  // The id header's call count is the list's own total only when the id is
  // all that is filtered on; with another filter beside it the total is the
  // narrower answer, and the header says so rather than claiming it.
  const idOnly = isIdOnlyFilter(filter);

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
    filter.resource && filteredKind && isPaymentRecordKind(filteredKind)
      ? [{ id: filter.resource, kind: filteredKind }]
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

  const envSnippet = `PAYPAL_API_BASE=${getProxyBaseUrl()}`;

  return (
    // gap-5, not the dashboard's usual gap-6: with the gap-3 inside the
    // filter section and its py-1.5 Filters summary, it is the room that
    // puts the whole table header on screen at 1280 by 720 (#1231).
    <div className="flex flex-col gap-5 p-4 sm:p-6 lg:p-8">
      <SeenMarker surface="requests" />

      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">API Requests</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Every call your app makes through PayPal Emulator&apos;s recording
          proxy: currently forwarding to{" "}
          <span
            className={
              mode === "offline"
                ? "font-mono text-violet-400"
                : "font-mono text-green-400"
            }
          >
            {mode === "offline" ? "the emulator" : `PayPal ${mode}`}
          </span>
          .{" "}
          {/* What the Duration column is, one hover, focus or click away
              rather than a paragraph above the table on every visit (#1231).
              The clock in the proxy route wraps the forward and nothing
              else, so PayPal Emulator's own writes are outside it: that is
              the right figure for judging PayPal, and a number whose scope
              is unstated is one a developer cannot use (#339). Zero is its
              own answer, and a real one: a cassette replay, a strict-replay
              miss, a refused body and a poll relay's own signature check are
              all answered by PayPal Emulator with no call to make. */}
          <Explanation
            align="start"
            // Below: the line sits at the top of the scrolling page, and a
            // panel above it opened under the sticky header and banner.
            side="bottom"
            explanation="Duration is the round trip to that target, and zero when PayPal Emulator answered the call itself: a cassette, a refusal, or a signature it verified on its own. PayPal Emulator's own recording is not counted in it."
            className="text-blue-400 underline underline-offset-2 hover:text-blue-300"
          >
            How duration is measured
          </Explanation>
        </p>
        {/* The comparison reads both environments' files whatever mode this
            page is in, so it is offered either way (#358). */}
        {!filtered && (
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            <ButtonLink
              href={ERROR_INBOX_HREF}
              variant="link"
              className="min-h-6 text-blue-400 hover:text-blue-300"
            >
              Group recurring errors
            </ButtonLink>
            <ButtonLink
              href={COMPARE_WITH_EMULATOR_HREF}
              variant="link"
              className="min-h-6 text-blue-400 hover:text-blue-300"
            >
              Compare sandbox answers with the emulator
            </ButtonLink>
          </div>
        )}
      </div>

      {/* The app's credentials and the API target disagree (#1192): above
          the list it explains, filtered or not. */}
      {credentialHint && <CredentialTargetHint hint={credentialHint} />}

      <SetupCallout envSnippet={envSnippet} folded={developerCall} />

      <RequestsFilter
        filter={filter}
        chipValues={chipValues}
        savedViews={savedViews}
      />

      {lookup && (
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-semibold text-zinc-100">
                {lookup === "resource"
                  ? "Calls that named one resource"
                  : lookup === "requestId"
                    ? "Calls that carried one request id"
                    : lookup === "log"
                      ? "One recorded call"
                      : lookup === "errorGroup"
                        ? "Calls in one error group"
                        : "Calls behind one health count"}
              </p>
              <p className="mt-0.5 text-xs text-zinc-400">
                {filter.resource ? (
                  <>
                    {filteredKinds.length > 0
                      ? `${filteredKinds
                          .map((each) => RESOURCE_KIND_LABELS[each])
                          .join(" and ")} `
                      : "Resource "}
                    <span className="font-mono break-all text-zinc-300">
                      {filter.resource}
                    </span>
                    , named in the path or the response body of{" "}
                    {callCount(total, idOnly)}. Nothing here is matched by
                    amount or by time.
                    {filteredKinds.length > 1 &&
                      " This id names more than one resource, so it has a timeline each: open the one you mean from the call that named it."}
                    {headerRef.length > 0 &&
                      !headerRowKey &&
                      ` ${NO_TIMELINE_FOR_ID}`}
                  </>
                ) : lookup === "requestId" ? (
                  <>
                    <span className="font-mono break-all text-zinc-300">
                      PayPal-Request-Id: {filter.requestId}
                    </span>
                    , sent with {callCount(total, idOnly)}. More than one means
                    an attempt and its retries.
                  </>
                ) : lookup === "log" ? (
                  <>
                    <span className="font-mono break-all text-zinc-300">
                      {filter.log}
                    </span>
                    {idOnly
                      ? total === 1
                        ? ", as the proxy recorded it."
                        : ", which is no longer recorded: the log keeps the newest 500 calls."
                      : `, ${callCount(total, idOnly)}.`}
                  </>
                ) : lookup === "health" && health ? (
                  <>
                    {healthCountLabel(health)}: {callCount(total, idOnly)},
                    newest first. PayPal Emulator keeps the newest{" "}
                    {ERROR_INBOX_WINDOW} calls, so the Health page can count
                    more than are listed here.
                  </>
                ) : group ? (
                  <>
                    {FAILURE_CLASS_LABELS[group.failureClass]}.{" "}
                    <span className="font-mono break-all text-zinc-300">
                      {group.method} {group.endpoint}
                    </span>{" "}
                    on the {group.target}: {errorGroupOutcome(group)}.{" "}
                    {callCount(total, idOnly)}, newest first.
                  </>
                ) : (
                  "This error group has no calls in the newest recorded requests. It aged out of the retained window, or the link is from another PayPal Emulator."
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
              {lookup === "errorGroup" && (
                <ButtonLink
                  href={ERROR_INBOX_HREF}
                  variant="link"
                  className="text-xs text-blue-400 hover:text-blue-300"
                >
                  Back to recurring errors
                </ButtonLink>
              )}
              {lookup === "health" && (
                <ButtonLink
                  href="/dashboard/health"
                  variant="link"
                  className="text-xs text-blue-400 hover:text-blue-300"
                >
                  Back to health
                </ButtonLink>
              )}
              {/* With other filters beside the id, the id alone can be
                  dropped: the chips above remove the others one by one. */}
              {!idOnly && (
                <ButtonLink
                  href={apiLogFilterHref(withoutIdFilters(filter))}
                  variant="link"
                  className="text-xs text-blue-400 hover:text-blue-300"
                >
                  {lookup === "errorGroup"
                    ? "Remove the group filter"
                    : lookup === "health"
                      ? "Remove the health filter"
                      : "Remove the id filter"}
                </ButtonLink>
              )}
              <ButtonLink
                href={REQUESTS_PATH}
                variant="link"
                className="text-xs text-blue-400 hover:text-blue-300"
              >
                Show all requests
              </ButtonLink>
            </div>
          </div>
        </Card>
      )}

      {/* Keyed on the `?log=` id: the row it names is opened by seeded
          state, so a soft navigation to another `?log=` link remounts the
          list and opens that one instead. */}
      <RequestsClient
        key={filter.log ?? ""}
        logs={logs}
        version={pkg.version}
        resourceRefs={refs}
        timelineRowKeys={timelineRowKeys}
        filter={filter}
        page={page}
        pageSize={pageSize}
        total={total}
      />
    </div>
  );
}

/**
 * "Point your app at the proxy": the one base URL and its Copy button.
 *
 * Open, as the page's first instruction, until the developer's own app has
 * called the proxy (hasDeveloperProxyCall). After that it is setup they have
 * already done, so it folds into a closed disclosure under the same title
 * (#1231), one click from the same snippet. A native `<details>`, so the
 * summary is a focusable control Enter and Space toggle, and a server
 * refresh leaves the developer's open or closed choice alone: React renders
 * no `open` attribute here, so it never resets one.
 */
function SetupCallout({
  envSnippet,
  folded,
}: {
  envSnippet: string;
  folded: boolean;
}) {
  const description = (
    <p className="mt-0.5 text-xs text-zinc-400">
      One base URL for every mode: offline it hits the emulator, with
      credentials it forwards to real PayPal. Requests are recorded either way;
      Authorization values are never stored.
    </p>
  );
  // min-w-0 + break-all: the env line is about 50 characters, however
  // getProxyBaseUrl composes the origin, and would otherwise hold this box at
  // its max-content width, pushing the callout past a 390px viewport.
  const snippet = (
    <div className="flex min-w-0 items-center gap-2 rounded border border-zinc-700 bg-zinc-950 px-3 py-2">
      <code className="font-mono text-xs break-all text-zinc-300">
        {envSnippet}
      </code>
      <CopyButton text={envSnippet} label="Copy" size="md" />
    </div>
  );

  if (folded) {
    return (
      <details
        data-testid="requests-setup-disclosure"
        className={cn("group", CARD, "py-2")}
      >
        <summary className="flex min-h-6 cursor-pointer list-none items-center gap-2 rounded py-1 text-sm font-semibold text-zinc-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500 [&::-webkit-details-marker]:hidden">
          <IconChevron
            open={false}
            className="text-zinc-400 group-open:rotate-90"
          />
          Point your app at the proxy
        </summary>
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1 pb-2">
          <div>{description}</div>
          {snippet}
        </div>
      </details>
    );
  }

  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-sm font-semibold text-zinc-100">
            Point your app at the proxy
          </p>
          {description}
        </div>
        {snippet}
      </div>
    </Card>
  );
}

/**
 * "3 calls", or with another filter beside the id, "3 calls that match every
 * active filter": the total is then the narrower answer, and stating it as
 * the id's whole history would be a claim the page did not check.
 */
function callCount(total: number, idOnly: boolean): string {
  if (idOnly) return total === 1 ? "1 call" : `${total} calls`;
  return total === 1
    ? "1 call that matches every active filter"
    : `${total} calls that match every active filter`;
}

/**
 * "Not found. GET /v2/checkout/orders/{id} on the emulator: HTTP 404
 * RESOURCE_NOT_FOUND": the failure a group stands for, in the header's words,
 * for the chip that names the group when an id holds the header.
 */
function errorGroupDescription(group: ErrorGroup): string {
  return `${FAILURE_CLASS_LABELS[group.failureClass]}. ${group.method} ${group.endpoint} on the ${group.target}: ${errorGroupOutcome(group)}`;
}
