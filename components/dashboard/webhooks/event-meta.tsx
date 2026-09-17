/**
 * The drawer's meta grid. Received, verified, forwarded and processed are four
 * INDEPENDENT states — none of them implies another — so each gets its own
 * tile rather than being folded into one status word.
 */

import type { WebhookEvent } from "@/types";
import { Badge } from "@/components/ui/badge";
import { ButtonLink } from "@/components/ui/button";
import { fmtTimeWithSeconds } from "@/lib/format";
import { FORWARD_BLOCK_REASONS } from "@/lib/webhook-policy";
import {
  verificationChip,
  verificationDetail,
} from "@/components/dashboard/webhooks/verification";

export function EventMeta({ event }: { event: WebhookEvent }) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
        <p className="text-xs text-zinc-400">Received</p>
        <p className="mt-1 text-xs text-zinc-300">
          {fmtTimeWithSeconds(event.timestamp)}
        </p>
      </div>
      <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
        <p className="text-xs text-zinc-400">Verified</p>
        <p className={`mt-1 text-xs ${verificationChip(event).className}`}>
          {verificationChip(event).label}
        </p>
      </div>
      <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
        <p className="text-xs text-zinc-400">Forwarded</p>
        <div className="mt-1">
          <Badge status={event.status} />
        </div>
      </div>
      <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
        <p className="text-xs text-zinc-400">Processed</p>
        <p
          className={`mt-1 text-xs ${
            event.processed === true ? "text-zinc-300" : "text-zinc-400"
          }`}
          title={
            event.processed === true
              ? "Studio applied this event to its own tables."
              : event.processed === false
                ? "Studio did not apply this event to its own tables — it only acts on events PayPal confirmed, or that it fetched itself."
                : "This event predates Studio tracking whether it applied events, and the code that stored it swallowed processing errors — so neither answer can be claimed."
          }
        >
          {event.processed === true
            ? "Applied to Studio's data"
            : event.processed === false
              ? "Not applied"
              : "Processing history unavailable"}
        </p>
      </div>
      <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
        <p className="text-xs text-zinc-400">Resource</p>
        <p className="mt-1 font-mono text-xs text-zinc-300">
          {event.resourceType}
        </p>
        <p className="font-mono text-xs text-zinc-400 truncate">
          {event.resourceId}
        </p>
        {/* The delivery names a resource, and the journey is the rest of that
            resource's story: the calls that created it, this delivery, its
            verification verdict and every forwarding attempt (#356, #447).
            Only offered when the payload actually named one, because the
            journey is looked up BY that id. */}
        {event.resourceId ? (
          <ButtonLink
            href={`/dashboard/journeys/${encodeURIComponent(event.resourceId)}`}
            variant="link"
            className="mt-1 text-xs text-blue-400 hover:text-blue-300"
            aria-label={`Inspect the journey for ${event.resourceId}`}
          >
            Inspect journey
          </ButtonLink>
        ) : null}
      </div>
      <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
        <p className="text-xs text-zinc-400">Retries</p>
        <p
          className={`mt-1 font-mono text-xs ${event.retries > 0 ? "text-amber-400" : "text-zinc-400"}`}
        >
          {event.retries} {event.retries === 1 ? "retry" : "retries"}
        </p>
      </div>
      <div className="col-span-2 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
        <p className="text-xs text-zinc-400">Signature</p>
        <p className={`mt-1 text-xs ${verificationChip(event).className}`}>
          {verificationDetail(event)}
        </p>
      </div>
      {event.blockReason && (
        <div
          className={`col-span-2 rounded-lg border px-3 py-2.5 ${
            event.status === "BLOCKED"
              ? "border-orange-900 bg-orange-950/30"
              : "border-red-900 bg-red-950/30"
          }`}
          data-testid="forward-rejection"
        >
          <p className="text-xs font-medium text-orange-300">
            {event.status === "BLOCKED"
              ? "Not forwarded to your app"
              : "Forwarded despite failing verification"}
          </p>
          <p className="mt-1 text-xs text-orange-200/80">
            {FORWARD_BLOCK_REASONS[event.blockReason]}
          </p>
          {event.status !== "BLOCKED" && (
            <p className="mt-1 text-xs text-red-300">
              Relayed because STUDIO_FORWARD_UNVERIFIED=true. Unset it to
              restore the fail-closed default.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
