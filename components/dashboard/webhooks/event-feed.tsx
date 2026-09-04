/**
 * The event feed: one page of payload-free delivery summaries, the row chips
 * that say what happened to each one, and the handler-acceptance line the
 * server measured over real deliveries only. Opening a row is the drawer's
 * cue — the full payload is fetched there, never listed here.
 */

import type { WebhookEventSummary, WebhookDeliveryStatus } from "@/types";
import { NO_REAL_DELIVERIES } from "@/lib/webhook-health";
import { fmtTimeWithSeconds } from "@/lib/format";
import { IconChevron } from "@/components/ui/icons";
import { Badge } from "@/components/ui/badge";
import { EmptyRow } from "@/components/ui/empty-state";
import { Pagination } from "@/components/ui/pagination";
import { RovingRow, RovingRowsProvider } from "@/components/ui/roving-rows";
import { isSyntheticEvent } from "@/components/dashboard/webhooks/verification";

export function EventFeed({
  events,
  total,
  page,
  pageSize,
  acceptanceRate,
  acceptanceOf,
  seededSamples,
  onSelect,
}: {
  /** One page of events, payload-free — the drawer fetches full details. */
  events: WebhookEventSummary[];
  /** Total events across all pages. */
  total: number;
  page: number;
  pageSize: number;
  /** 2xx share of real forwarded deliveries; null when there are none. */
  acceptanceRate: number | null;
  /** How many real deliveries `acceptanceRate` is measured over. */
  acceptanceOf: number;
  /**
   * Seeded samples excluded from the rate. Named on screen so the tiles
   * above — which count the feed as listed — cannot read as a contradiction
   * of "no real deliveries yet".
   */
  seededSamples: number;
  /** Open this event in the payload drawer. */
  onSelect: (id: string) => void;
}) {
  return (
    <section>
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-widest text-zinc-400">
          Event Feed
        </h2>
        <span
          className="text-xs text-zinc-400"
          title={
            acceptanceRate === null
              ? "Seeded sample deliveries don't count — their outcomes are fixtures. Capture an order from the Test Lab to measure your handler."
              : `Share of the ${acceptanceOf} real ${acceptanceOf === 1 ? "delivery" : "deliveries"} Studio forwarded that your handler answered 2xx. Seeded samples excluded.`
          }
        >
          {acceptanceRate === null
            ? seededSamples > 0
              ? `${NO_REAL_DELIVERIES} · ${seededSamples} seeded ${seededSamples === 1 ? "sample" : "samples"}`
              : NO_REAL_DELIVERIES
            : `${acceptanceRate}% handler acceptance · last ${acceptanceOf} real ${
                acceptanceOf === 1 ? "delivery" : "deliveries"
              }`}
        </span>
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
                <th className="px-5 py-3.5 text-left font-medium text-zinc-400" />
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {events.length === 0 && (
                <EmptyRow
                  colSpan={6}
                  message="No events received yet."
                  hint="Start the tunnel or fire a test event from the Test Lab."
                />
              )}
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
                      {event.verification === "failed" && (
                        <span
                          className="ml-2 rounded border border-red-900 bg-red-950/40 px-1.5 py-0.5 text-[10px] font-medium text-red-400"
                          title="The signature did not verify — this payload is forged or was modified in transit."
                        >
                          invalid signature
                        </span>
                      )}
                      {event.verification === "verification-pending" && (
                        <span
                          className="ml-2 rounded border border-amber-900 bg-amber-950/40 px-1.5 py-0.5 text-[10px] font-medium text-amber-400"
                          title="Studio could not reach PayPal to verify this delivery. It is held, not rejected — re-verify it from the drawer."
                        >
                          verification pending
                        </span>
                      )}
                      {event.status === "BLOCKED" && (
                        <span
                          className="ml-2 rounded border border-orange-900 bg-orange-950/40 px-1.5 py-0.5 text-[10px] font-medium text-orange-400"
                          title="Studio did not forward this delivery to your app."
                        >
                          not forwarded
                        </span>
                      )}
                      {event.verification === "polled" && (
                        <span
                          className="ml-2 rounded border border-orange-900 bg-orange-950/40 px-1.5 py-0.5 text-[10px] font-medium text-orange-400"
                          title="Fetched from PayPal's webhook-events API (poll mode) — authentic by provenance, but no delivery signature exists."
                        >
                          polled
                        </span>
                      )}
                      {event.verification === "unverified" &&
                        !isSyntheticEvent(event.id) && (
                          <span
                            className="ml-2 rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400"
                            title="Signature not checked — Studio needs credentials and an active tunnel-registered webhook to verify."
                          >
                            unverified
                          </span>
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
                      <StatusCell status={event.status} />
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
        />
      </div>
    </section>
  );
}

// ─── Status badge with tooltip ────────────────────────────────────────────────

const STATUS_TOOLTIPS: Record<WebhookDeliveryStatus, string> = {
  DELIVERED: "Studio forwarded the event and your endpoint returned 2xx.",
  FAILED: "Delivery failed — endpoint returned an error or timed out.",
  BLOCKED:
    "Studio refused to forward this delivery — it did not pass signature " +
    "verification. Stored here for inspection; your app never received it.",
  PENDING: "Received by Studio but not forwarded (no STUDIO_FORWARD_URL set).",
};

function StatusCell({ status }: { status: WebhookDeliveryStatus }) {
  return (
    <span className="group relative inline-block">
      <Badge status={status} />
      <span className="pointer-events-none absolute bottom-full left-1/2 mb-2 w-max max-w-52 -translate-x-1/2 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs leading-snug text-zinc-300 opacity-0 shadow-lg transition-opacity duration-150 group-hover:opacity-100">
        {STATUS_TOOLTIPS[status]}
      </span>
    </span>
  );
}
