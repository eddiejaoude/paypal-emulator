/**
 * The event feed: one page of payload-free delivery summaries, the row chips
 * that say what happened to each one, and the handler-acceptance line the
 * server measured over real deliveries only. Opening a row is the drawer's
 * cue — the full payload is fetched there, never listed here.
 */

import type { WebhookEventSummary, WebhookDeliveryStatus } from "@/types";
import {
  NO_ANSWER,
  NO_REAL_DELIVERIES,
  SAMPLE_ATTEMPT_EXPLANATION,
  SAMPLE_EXPLANATION,
  SAMPLE_LABEL,
  acceptanceWindow,
  isMockEvent,
  isUntouchedSample,
} from "@/lib/webhook-health";
import { FAULT_CASES } from "@/lib/webhook-policy";
import { fmtTimeWithSeconds } from "@/lib/format";
import { IconChevron } from "@/components/ui/icons";
import { Badge } from "@/components/ui/badge";
import { Explanation } from "@/components/ui/explanation";
import { EmptyRow } from "@/components/ui/empty-state";
import { Pagination } from "@/components/ui/pagination";
import { RovingRow, RovingRowsProvider } from "@/components/ui/roving-rows";
import { isSyntheticEvent } from "@/components/dashboard/webhooks/verification";
import { SectionLabel } from "@/components/ui/section-label";

export function EventFeed({
  events,
  total,
  page,
  pageSize,
  acceptanceRate,
  acceptanceOf,
  acceptanceNoAnswer,
  seededSamples,
  filterParams,
  onSelect,
}: {
  /** One page of events, payload-free — the drawer fetches full details. */
  events: WebhookEventSummary[];
  /** Total events across all pages. */
  total: number;
  page: number;
  pageSize: number;
  /** 2xx share of real deliveries the handler answered; null when none was. */
  acceptanceRate: number | null;
  /** How many real deliveries the handler answered: what the rate is over. */
  acceptanceOf: number;
  /**
   * Real forwarded deliveries nothing answered at all (#1181): counted
   * apart, never as rejections, and worded as the Overview card words them.
   */
  acceptanceNoAnswer: number;
  /**
   * Seeded samples excluded from the rate. Named on screen so the tiles
   * above — which count the feed as listed — cannot read as a contradiction
   * of "no real deliveries yet".
   */
  seededSamples: number;
  /**
   * The query a narrowed feed is addressed by (a Health page count, #353),
   * kept on every page link. Absent for the whole feed.
   */
  filterParams?: Record<string, string> | undefined;
  /** Open this event in the payload drawer. */
  onSelect: (id: string) => void;
}) {
  const measured = acceptanceRate !== null || acceptanceNoAnswer > 0;
  const scope = acceptanceWindow({
    answered: acceptanceOf,
    noAnswer: acceptanceNoAnswer,
  });
  const real = (n: number) =>
    `${n} real ${n === 1 ? "delivery" : "deliveries"}`;
  return (
    <section>
      <div className="mb-3 flex items-center justify-between">
        <SectionLabel>Event Feed</SectionLabel>
        <Explanation
          align="end"
          className="text-xs text-zinc-400"
          explanation={
            !measured
              ? "Seeded sample deliveries don't count because their outcomes are fixtures. Capture an order from the Test Lab to measure your handler."
              : acceptanceRate === null
                ? `Nothing answered at the forward target for the ${real(acceptanceNoAnswer)} PayPal Emulator forwarded, so there is no acceptance to measure yet. Start your app, then retry the delivery.`
                : `Share of the ${real(acceptanceOf)} your handler answered that were 2xx.${
                    acceptanceNoAnswer > 0
                      ? ` ${acceptanceNoAnswer} more got no answer at all and ${acceptanceNoAnswer === 1 ? "is" : "are"} not counted as rejections.`
                      : ""
                  } Seeded samples and Test Lab fault tests excluded.`
          }
        >
          {!measured
            ? seededSamples > 0
              ? `${NO_REAL_DELIVERIES} · ${seededSamples} seeded ${seededSamples === 1 ? "sample" : "samples"}`
              : NO_REAL_DELIVERIES
            : `${acceptanceRate === null ? NO_ANSWER : `${acceptanceRate}% handler acceptance`} · last ${scope}`}
        </Explanation>
      </div>
      <div className="rounded-lg border border-zinc-800 bg-zinc-900">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[44rem] text-sm">
            <thead>
              <tr className="border-b border-zinc-800">
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Event type
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Resource ID
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Status
                </th>
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                  Retries
                </th>
                {/* Reserves the width one full timestamp needs, so
                            the column never wins the auto-layout squeeze and
                            wraps "Sep 3, 04:54:26 PM" over three lines. */}
                <th className="min-w-[9.5rem] whitespace-nowrap px-5 py-3.5 text-left font-medium text-zinc-400">
                  Timestamp
                </th>
                {/* Named for a screen reader only: the chevron is a cue
                    for the row, which opens the event's drawer, so the
                    visible header stays empty, but an unnamed column is
                    announced as nothing (axe empty-table-header, #640).
                    `relative` makes this cell the sr-only label's
                    containing block. Without it the absolutely positioned
                    label escapes the overflow-x-auto wrapper, sits at the
                    table's right edge, and scrolls the whole document
                    sideways on a phone. */}
                <th className="relative px-5 py-3.5 text-left font-medium text-zinc-400">
                  <span className="sr-only">Details</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {events.length === 0 &&
                (filterParams ? (
                  <EmptyRow
                    colSpan={6}
                    // The count outlives the rows it counted only where
                    // pruneUnauthenticatedTunnelEvents (lib/webhook-store)
                    // sweeps them; a factory reset empties the history too.
                    message="No stored delivery matches this count."
                    hint="PayPal Emulator keeps only the newest failed or unverified tunnel deliveries, so these have been pruned."
                  />
                ) : (
                  <EmptyRow
                    colSpan={6}
                    message="No events received yet."
                    hint="Start the tunnel or fire a test event from the Test Lab."
                  />
                ))}
              <RovingRowsProvider count={events.length}>
                {events.map((event, i) => (
                  <RovingRow
                    key={event.id}
                    index={i}
                    onOpen={() => onSelect(event.id)}
                    label={`Inspect ${event.type} event ${event.id}`}
                    className="transition-colors hover:bg-zinc-800/60 focus-visible:bg-zinc-800/60"
                  >
                    <td className="px-5 py-4">
                      <span className="font-mono text-xs font-medium text-zinc-300">
                        {event.type}
                      </span>
                      {/* Text, not a hue: the word is the marker, and it is
                          its own button so the status button's accessible
                          name stays the status alone. */}
                      {isMockEvent(event) && (
                        <Explanation
                          wrapperClassName="ml-2"
                          className="border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400"
                          explanation={SAMPLE_EXPLANATION}
                        >
                          {SAMPLE_LABEL}
                        </Explanation>
                      )}
                      {event.faultCase && (
                        <Explanation
                          wrapperClassName="ml-2"
                          className="border border-sky-900 bg-sky-950/40 px-1.5 py-0.5 text-[10px] font-medium text-sky-300"
                          explanation={`PayPal Emulator-generated test traffic. ${FAULT_CASES[event.faultCase].detail}`}
                        >
                          test: {FAULT_CASES[event.faultCase].label}
                        </Explanation>
                      )}
                      {event.verification === "failed" && (
                        <Explanation
                          wrapperClassName="ml-2"
                          className="border border-red-900 bg-red-950/40 px-1.5 py-0.5 text-[10px] font-medium text-red-400"
                          explanation="The signature did not verify. This payload is forged or was modified in transit."
                        >
                          invalid signature
                        </Explanation>
                      )}
                      {event.verification === "verification-pending" && (
                        <Explanation
                          wrapperClassName="ml-2"
                          className="border border-amber-900 bg-amber-950/40 px-1.5 py-0.5 text-[10px] font-medium text-amber-400"
                          explanation="PayPal Emulator could not reach PayPal to verify this delivery. It is held, not rejected. Re-verify it from the drawer."
                        >
                          verification pending
                        </Explanation>
                      )}
                      {event.status === "BLOCKED" && (
                        <Explanation
                          wrapperClassName="ml-2"
                          className="border border-orange-900 bg-orange-950/40 px-1.5 py-0.5 text-[10px] font-medium text-orange-400"
                          explanation="PayPal Emulator did not forward this delivery to your app."
                        >
                          not forwarded
                        </Explanation>
                      )}
                      {event.verification === "polled" && (
                        <Explanation
                          wrapperClassName="ml-2"
                          className="border border-orange-900 bg-orange-950/40 px-1.5 py-0.5 text-[10px] font-medium text-orange-400"
                          explanation="Fetched from PayPal's webhook-events API in poll mode. It is authentic by provenance, but no delivery signature exists."
                        >
                          polled
                        </Explanation>
                      )}
                      {event.verification === "unverified" &&
                        !isSyntheticEvent(event.id) && (
                          <Explanation
                            wrapperClassName="ml-2"
                            className="border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400"
                            explanation="Signature not checked. PayPal Emulator needs credentials and an active tunnel-registered webhook to verify."
                          >
                            unverified
                          </Explanation>
                        )}
                    </td>
                    <td className="px-5 py-4">
                      {/* Real PayPal resource ids are longer than the
                                seeded samples; truncate rather than wrap, so
                                one delivery stays one row. */}
                      <span
                        title={event.resourceId}
                        className="block max-w-[12rem] truncate font-mono text-xs text-zinc-400"
                      >
                        {event.resourceId}
                      </span>
                    </td>
                    <td className="px-5 py-4">
                      <StatusCell
                        status={event.status}
                        explanation={
                          // Only while nothing has been sent: Retry forward
                          // turns a dropped row into an ordinary delivery,
                          // and its status tooltip is then the usual one.
                          event.faultCase === "dropped" &&
                          event.status === "PENDING"
                            ? DROPPED_TOOLTIP
                            : // The same rule for a seeded row: its fixture
                              // status is described as one until a real
                              // retry makes it more than that.
                              isUntouchedSample(event)
                              ? SAMPLE_ATTEMPT_EXPLANATION
                              : undefined
                        }
                      />
                    </td>
                    <td className="px-5 py-4">
                      <span
                        className={`font-mono text-xs ${event.retries > 0 ? "text-amber-400" : "text-zinc-400"}`}
                      >
                        {event.retries}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-5 py-4 text-xs text-zinc-400">
                      {fmtTimeWithSeconds(event.timestamp)}
                    </td>
                    <td className="px-5 py-4">
                      <span className="text-xs text-zinc-400 group-hover:text-zinc-400">
                        <IconChevron open={false} />
                      </span>
                    </td>
                  </RovingRow>
                ))}
              </RovingRowsProvider>
            </tbody>
          </table>
        </div>
        <Pagination
          page={page}
          pageSize={pageSize}
          total={total}
          basePath="/dashboard/webhooks"
          label="events"
          hint="click an event to inspect payload and delivery history"
          {...(filterParams ? { extraParams: filterParams } : {})}
        />
      </div>
    </section>
  );
}

// ─── Status badge with tooltip ────────────────────────────────────────────────

const STATUS_TOOLTIPS: Record<WebhookDeliveryStatus, string> = {
  DELIVERED:
    "PayPal Emulator forwarded the event and your endpoint returned 2xx.",
  FAILED:
    "Delivery failed because the endpoint returned an error or timed out.",
  BLOCKED:
    "PayPal Emulator refused to forward this delivery because it did not pass signature " +
    "verification. Stored here for inspection. Your app never received it.",
  PENDING:
    "Received by PayPal Emulator but not forwarded (no forward target set).",
};

/** A dropped fault test is PENDING for its own reason, not a missing URL. */
const DROPPED_TOOLTIP =
  "Dropped on purpose by a PayPal Emulator-generated test. No HTTP delivery was attempted.";

function StatusCell({
  status,
  explanation,
}: {
  status: WebhookDeliveryStatus;
  /** Replaces the status's general tooltip when the row has a more exact one. */
  explanation?: string | undefined;
}) {
  return (
    <Explanation explanation={explanation ?? STATUS_TOOLTIPS[status]}>
      <Badge status={status} />
    </Explanation>
  );
}
