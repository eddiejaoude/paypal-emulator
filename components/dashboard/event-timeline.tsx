import Link from "next/link";
import { fmtTimeWithSeconds } from "@/lib/format";
import { paymentTimelineKey, withKeys } from "@/lib/list-keys";
import type { PaymentTimelineEvent } from "@/types";

const TIMELINE_DOT: Record<PaymentTimelineEvent["type"], string> = {
  info: "bg-zinc-500",
  success: "bg-green-400",
  error: "bg-red-400",
  webhook: "bg-blue-400",
};

const TIMELINE_LABEL: Record<PaymentTimelineEvent["type"], string> = {
  info: "text-zinc-300",
  success: "text-green-400",
  error: "text-red-400",
  webhook: "text-blue-400",
};

/**
 * One resource's timeline as a vertical list of dots: the payment page's
 * lifecycle and the subscription page's (#1218), which differ in what they
 * put on it (lib/paypal.ts builds both) and not in how it reads.
 *
 * In the order given. A delivery entry links to that delivery in the
 * Webhooks drawer; every webhook entry on the payment page reads "Webhook
 * fired", so the link is described by its detail line (the event type and
 * outcome) to tell one delivery from the next. `idPrefix` keeps those
 * detail ids unique on the page.
 */
export function EventTimeline({
  events,
  idPrefix,
}: {
  events: readonly PaymentTimelineEvent[];
  idPrefix: string;
}) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900 p-6">
      <div className="space-y-0">
        {withKeys(events, paymentTimelineKey).map(({ key, row: ev }, i) => {
          const detailId = `${idPrefix}-detail-${i}`;
          const labelClass = `text-sm font-medium ${TIMELINE_LABEL[ev.type]}`;
          return (
            <div key={key} className="flex items-start gap-4">
              {/* Dot + connector */}
              <div className="flex flex-col items-center">
                <div
                  className={`mt-1 h-2.5 w-2.5 flex-shrink-0 rounded-full ${TIMELINE_DOT[ev.type]}`}
                />
                {i < events.length - 1 && (
                  <div
                    className="w-px flex-1 bg-zinc-800 mt-1.5"
                    style={{ minHeight: "36px" }}
                  />
                )}
              </div>

              {/* Content */}
              <div className="flex-1 min-w-0 pb-6">
                <div className="flex items-baseline justify-between gap-4">
                  {ev.href ? (
                    // py/-my: a 24px tall target without moving the row.
                    <Link
                      href={ev.href}
                      aria-describedby={ev.detail ? detailId : undefined}
                      className={`${labelClass} -my-0.5 rounded-sm py-0.5 transition-colors hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500`}
                    >
                      {ev.label}
                    </Link>
                  ) : (
                    <span className={labelClass}>{ev.label}</span>
                  )}
                  <span className="flex-shrink-0 font-mono text-xs text-zinc-400">
                    {fmtTimeWithSeconds(ev.timestamp)}
                  </span>
                </div>
                {ev.detail && (
                  <p
                    id={detailId}
                    className="mt-1 font-mono text-xs break-words text-zinc-400"
                  >
                    {ev.detail}
                  </p>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
