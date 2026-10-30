import Link from "next/link";
import { fmtDateTimeMedium } from "@/lib/format";
import { webhookEventHref } from "@/lib/webhook-event-href";
import { EmptyPanel } from "@/components/ui/empty-state";
import { SectionLabel } from "@/components/ui/section-label";
import type { WebhookDeliveryStatus, WebhookEventSummary } from "@/types";

/** How a delivery's outcome reads, so the status is never color alone. */
const STATUS_TEXT: Record<WebhookDeliveryStatus, string> = {
  DELIVERED: "Delivered",
  FAILED: "Failed",
  BLOCKED: "Blocked",
  PENDING: "Pending",
};

const STATUS_CLASS: Record<WebhookDeliveryStatus, string> = {
  DELIVERED: "text-green-400",
  FAILED: "text-red-400",
  BLOCKED: "text-amber-400",
  PENDING: "text-zinc-400",
};

/** Deliveries an Events tab lists. */
export const EVENTS_SHOWN = 50;

/** Where deliveries come from when PayPal Emulator is pointed at the sandbox. */
export const SANDBOX_DELIVERIES_HINT =
  "Deliveries PayPal sends through the tunnel or the poll relay land here.";

/**
 * The webhook deliveries that named a resource, newest first, each opening
 * that delivery in the Webhooks drawer (`/dashboard/webhooks?event=<id>`):
 * the Events tab of the payment, invoice, payout and customer pages (#1223).
 *
 * Matched by the ids the payload carried (lib/webhook-store.ts), never by
 * amount or time. `total` exceeds the rows only when the read was bounded,
 * and the heading then says how many are shown.
 */
export function DeliveryList({
  deliveries,
  total,
  emptyHint,
  headingId,
  countNote,
}: {
  deliveries: readonly WebhookEventSummary[];
  total: number;
  /** What would put a delivery here, for the empty state. */
  emptyHint: string;
  headingId: string;
  /** What the count is across, when that is narrower than it reads. */
  countNote?: string;
}) {
  return (
    <section aria-labelledby={headingId}>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SectionLabel id={headingId}>Webhook deliveries</SectionLabel>
        {total > 0 && (
          <span className="text-xs text-zinc-400">
            {total > deliveries.length
              ? `Showing the ${deliveries.length} most recent of ${total}`
              : total === 1
                ? "1 delivery"
                : `${total} deliveries`}
            {countNote ? ` ${countNote}` : ""}
          </span>
        )}
      </div>
      {deliveries.length === 0 ? (
        <EmptyPanel
          message="No webhook deliveries name this id yet."
          hint={emptyHint}
        />
      ) : (
        <div className="rounded-lg border border-zinc-800 bg-zinc-900">
          <ul className="divide-y divide-zinc-800">
            {deliveries.map((delivery) => (
              <li
                key={delivery.id}
                className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-5 py-3 text-xs"
              >
                <Link
                  href={webhookEventHref(delivery.id)}
                  className="min-w-0 flex-1 rounded-sm font-mono break-all text-zinc-300 underline-offset-2 transition-colors hover:text-blue-400 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
                >
                  {delivery.type}
                </Link>
                {delivery.resourceId && (
                  <span className="font-mono break-all text-zinc-400">
                    {delivery.resourceId}
                  </span>
                )}
                <span
                  className={`font-semibold ${STATUS_CLASS[delivery.status]}`}
                >
                  {STATUS_TEXT[delivery.status]}
                </span>
                <time
                  dateTime={delivery.timestamp}
                  className="font-mono text-zinc-400"
                >
                  {fmtDateTimeMedium(delivery.timestamp)}
                </time>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
