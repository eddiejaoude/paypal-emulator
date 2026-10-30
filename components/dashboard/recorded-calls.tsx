import Link from "next/link";
import {
  countApiLogsForResource,
  getApiLogSummariesForResource,
  type ApiLogSummary,
} from "@/lib/api-log-store";
import { fmtTimeWithSeconds, httpStatusClass } from "@/lib/format";
import { NO_CALLS_FOR_ID, type ResourceKind } from "@/lib/request-correlation";
import { apiLogFilterHref } from "@/lib/request-filters";
import { InspectJourneyLink } from "@/components/dashboard/inspect-journey-link";
import { ButtonLink } from "@/components/ui/button";
import { EmptyPanel } from "@/components/ui/empty-state";
import { SectionLabel } from "@/components/ui/section-label";

/**
 * The recorded calls that named a resource, newest first, each linking to
 * its row on API Requests: the subscription page's Overview and the Logs
 * tab of the payment, invoice, payout and customer pages (#1218, #1223).
 *
 * A bounded list, not a page: `total` says how many there are, and `allHref`
 * opens all of them on API Requests, which paginates. Correlated by id and
 * kind (api_log_resources), never by amount or time, so a call is listed
 * only when its path or response body named the id.
 */
export function RecordedCalls({
  calls,
  total,
  allHref,
  scope,
  journeyId,
  headingId,
}: {
  calls: readonly ApiLogSummary[];
  /** Every call that matched, not only the ones listed. */
  total: number;
  /** API Requests filtered to the same calls; omitted when no one filter can. */
  allHref?: string;
  /** What a call had to name to be listed, for the empty state's hint. */
  scope: React.ReactNode;
  /** The id a journey can be opened for, when the resource has one. */
  journeyId?: string;
  headingId: string;
}) {
  return (
    <section aria-labelledby={headingId}>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SectionLabel id={headingId}>Recorded API calls</SectionLabel>
        {total > 0 && (
          <span className="text-xs text-zinc-400">
            {total > calls.length
              ? `Showing the ${calls.length} most recent of ${total}`
              : total === 1
                ? "1 call"
                : `${total} calls`}
          </span>
        )}
      </div>
      {calls.length === 0 ? (
        <EmptyPanel
          message={NO_CALLS_FOR_ID}
          hint={
            <>
              Only calls that named {scope} in their path or response body are
              listed here, and nothing is matched by amount or by time.{" "}
              <ButtonLink
                href="/docs/api-proxy"
                variant="link"
                className="text-blue-400 hover:text-blue-300"
              >
                Point your app at the recording proxy
              </ButtonLink>{" "}
              and its calls land here.
            </>
          }
        />
      ) : (
        <div className="rounded-lg border border-zinc-800 bg-zinc-900">
          <ul className="divide-y divide-zinc-800">
            {calls.map((call) => (
              <li
                key={call.id}
                className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-5 py-3 text-xs"
              >
                <span className="font-mono font-semibold text-zinc-300">
                  {call.method}
                </span>
                <Link
                  href={apiLogFilterHref({ log: call.id })}
                  className="min-w-0 flex-1 rounded-sm font-mono break-all text-zinc-300 underline-offset-2 transition-colors hover:text-blue-400 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
                >
                  {call.path}
                </Link>
                <span
                  className={`font-mono font-semibold ${call.status === 0 ? "text-red-400" : httpStatusClass(call.status)}`}
                >
                  {call.status === 0 ? "network error" : call.status}
                </span>
                <span className="font-mono text-zinc-400">
                  {fmtTimeWithSeconds(call.createdAt)}
                </span>
              </li>
            ))}
          </ul>
          {(allHref || journeyId) && (
            <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-t border-zinc-800 px-5 py-3">
              {allHref && (
                <ButtonLink
                  href={allHref}
                  variant="link"
                  className="text-xs text-blue-400 hover:text-blue-300"
                >
                  {total === 1
                    ? "Open the call that named this id"
                    : `Open all ${total} calls that named this id`}
                </ButtonLink>
              )}
              {/* The list says WHICH calls named this id; the journey says
                  what happened, in order, with the deliveries and handler
                  attempts that named it too (#356, #447). */}
              {journeyId && (
                <InspectJourneyLink id={journeyId} className="text-xs" />
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** Calls a Logs tab lists before handing the rest to API Requests. */
export const LOGS_SHOWN = 20;

/**
 * One resource's Logs tab (#1223): the newest calls that named the id as
 * this kind, their count, the API Requests view of all of them and the
 * journey for the id. The payment page's Recorded API calls section, moved
 * into its own tab and shared by the invoice and payout pages.
 */
export async function ResourceLogs({
  id,
  kind,
}: {
  id: string;
  kind: ResourceKind;
}) {
  const [calls, total] = await Promise.all([
    getApiLogSummariesForResource(id, kind, LOGS_SHOWN),
    countApiLogsForResource(id, kind),
  ]);
  return (
    <RecordedCalls
      calls={calls}
      total={total}
      allHref={apiLogFilterHref({ resource: id, kind })}
      scope={<span className="font-mono">{id}</span>}
      journeyId={id}
      headingId="object-logs-title"
    />
  );
}
