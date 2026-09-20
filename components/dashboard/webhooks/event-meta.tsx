/**
 * The drawer's meta. Received, verified, forwarded and processed are four
 * INDEPENDENT states — none of them implies another — so they are drawn as a
 * directed pipeline whose connectors carry DIRECTION (PayPal → Studio →
 * your app), never a propagated status: a delivery Studio refused to forward
 * can still be signed, stored and applied, and the strip must not read as a
 * single flow that failed or succeeded together.
 */

import type { WebhookEvent, WebhookDeliveryStatus } from "@/types";
import { InspectJourneyLink } from "@/components/dashboard/inspect-journey-link";
import { CopyButton } from "@/components/ui/copy-button";
import { fmtTimeWithSeconds } from "@/lib/format";
import { FORWARD_BLOCK_REASONS } from "@/lib/webhook-policy";
import {
  verificationChip,
  verificationDetail,
} from "@/components/dashboard/webhooks/verification";

// ─── Directed independent-state pipeline ─────────────────────────────────────

/**
 * A stage's verdict hue. The states are independent, so the hues are read
 * per stage — the `→` between them is always zinc and never borrows one.
 *
 *   ok       settled and good (delivered, verified, applied)
 *   failed   the stage itself judged badly (signature failed, handler errored)
 *   blocked  Studio refused — a policy decision, not a handler failure
 *   pending  waiting on an answer that has not arrived
 *   none     over, or never ran, with nothing to grade
 */
type StageOutcome = "ok" | "failed" | "blocked" | "pending" | "none";

interface PipelineStage {
  name: "Received" | "Verified" | "Forwarded" | "Processed";
  /**
   * Which leg of the transfer this stage sits on, in the vocabulary the
   * transfer union uses (`direction: inbound | outbound`). `null` for the
   * two Studio-internal steps, which move no payload.
   */
  direction: "inbound" | "outbound" | null;
  /** The leg in words — who hands the payload to whom. */
  route: string;
  /** The stage's own answer: a timestamp, a verdict, a status word. */
  verdict: string;
  outcome: StageOutcome;
  /** The longer explanation, where the verdict word is not enough. */
  hint?: string;
}

const OUTCOME_DOT: Record<StageOutcome, string> = {
  ok: "bg-green-400",
  failed: "bg-red-400",
  blocked: "bg-orange-400",
  pending: "bg-amber-400",
  none: "bg-zinc-500",
};

const OUTCOME_TEXT: Record<StageOutcome, string> = {
  ok: "text-green-400",
  failed: "text-red-400",
  blocked: "text-orange-400",
  pending: "text-amber-400",
  none: "text-zinc-400",
};

function verificationOutcome(event: WebhookEvent): StageOutcome {
  switch (event.verification) {
    case "verified":
    case "studio-signed":
      return "ok";
    case "failed":
      return "failed";
    case "verification-pending":
      return "pending";
    default:
      // Polled and unchecked deliveries carry no signature verdict to grade.
      return "none";
  }
}

function forwardOutcome(status: WebhookDeliveryStatus): StageOutcome {
  switch (status) {
    case "DELIVERED":
      return "ok";
    case "FAILED":
      return "failed";
    case "BLOCKED":
      return "blocked";
    default:
      return "none";
  }
}

function stagesFor(event: WebhookEvent): PipelineStage[] {
  const chip = verificationChip(event);
  return [
    {
      name: "Received",
      direction: "inbound",
      route: "PayPal → Studio",
      verdict: fmtTimeWithSeconds(event.timestamp),
      outcome: "ok",
    },
    {
      name: "Verified",
      direction: null,
      route: "Studio check",
      verdict: chip.label,
      outcome: verificationOutcome(event),
      hint: verificationDetail(event),
    },
    {
      name: "Forwarded",
      direction: "outbound",
      route: "Studio → your app",
      verdict: event.status,
      outcome: forwardOutcome(event.status),
      hint:
        event.status === "BLOCKED"
          ? "Studio refused to forward this delivery — it did not pass signature verification."
          : undefined,
    },
    {
      name: "Processed",
      direction: null,
      route: "Studio data",
      verdict:
        event.processed === true
          ? "Applied to Studio's data"
          : event.processed === false
            ? "Not applied"
            : "Processing history unavailable",
      outcome: event.processed === true ? "ok" : "none",
      hint:
        event.processed === true
          ? "Studio applied this event to its own tables."
          : event.processed === false
            ? "Studio did not apply this event to its own tables — it only acts on events PayPal confirmed, or that it fetched itself."
            : "This event predates Studio tracking whether it applied events, and the code that stored it swallowed processing errors — so neither answer can be claimed.",
    },
  ];
}

/**
 * The four states as one directed strip. A stage's verdict element is keyed
 * BY the verdict: when a re-verify or retry changes the answer, React mounts
 * a fresh node and the `starting:` styles play the arrival transition for
 * exactly the stage that changed. Under prefers-reduced-motion there is no
 * transition to play, so the new verdict is simply there — same change, no
 * travel.
 */
function DeliveryPipeline({ event }: { event: WebhookEvent }) {
  return (
    <ol
      aria-label="Delivery pipeline"
      className="col-span-2 flex items-stretch gap-1.5"
    >
      {stagesFor(event).map((stage, i) => (
        <li
          key={stage.name}
          className="flex min-w-0 flex-1 items-center gap-1.5"
        >
          {/* Direction, not implication: the arrow is always zinc whatever
              verdicts sit either side of it. */}
          {i > 0 && (
            <span aria-hidden className="shrink-0 text-zinc-600">
              →
            </span>
          )}
          <div
            className="min-w-0 flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-2"
            title={stage.hint}
          >
            <p className="flex items-center gap-1.5 text-xs text-zinc-400">
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${OUTCOME_DOT[stage.outcome]} ${
                  stage.outcome === "pending"
                    ? "animate-pulse motion-reduce:animate-none"
                    : ""
                }`}
              />
              {stage.name}
            </p>
            <p className="mt-0.5 text-[10px] text-zinc-500">{stage.route}</p>
            <p
              key={stage.verdict}
              className={`mt-0.5 font-mono text-xs transition-[opacity,transform] duration-700 ease-out starting:translate-y-1 starting:opacity-0 motion-reduce:transition-none ${OUTCOME_TEXT[stage.outcome]}`}
            >
              {stage.verdict}
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}

// ─── Meta grid ────────────────────────────────────────────────────────────────

export function EventMeta({ event }: { event: WebhookEvent }) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <DeliveryPipeline event={event} />

      <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
        <p className="text-xs text-zinc-400">Resource</p>
        <p className="mt-1 font-mono text-xs text-zinc-300">
          {event.resourceType}
        </p>
        {event.resourceId ? (
          <div className="mt-0.5 flex items-center gap-2">
            <p className="min-w-0 truncate font-mono text-xs text-zinc-400">
              {event.resourceId}
            </p>
            <CopyButton text={event.resourceId} label="Copy resource ID" />
          </div>
        ) : null}
        {/* The delivery names a resource, and the journey is the rest of that
            resource's story: the calls that created it, this delivery, its
            verification verdict and every forwarding attempt (#356, #447).
            Only offered when the payload actually named one, because the
            journey is looked up BY that id. */}
        {event.resourceId ? (
          <InspectJourneyLink id={event.resourceId} className="mt-1 text-xs" />
        ) : null}
        {/* The event's other evidence: the order a capture belongs to and
            the subscription a sale paid into (extracted from the payload at
            ingest, lib/event-mapping). Each is a resource id too, so each
            resolves its own journey the same way. */}
        {event.relatedOrderId && (
          <p className="mt-1.5 font-mono text-xs text-zinc-400">
            order <span className="text-zinc-300">{event.relatedOrderId}</span>{" "}
            <InspectJourneyLink id={event.relatedOrderId} />
          </p>
        )}
        {event.relatedSubscriptionId && (
          <p className="mt-1 font-mono text-xs text-zinc-400">
            subscription{" "}
            <span className="text-zinc-300">{event.relatedSubscriptionId}</span>{" "}
            <InspectJourneyLink id={event.relatedSubscriptionId} />
          </p>
        )}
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
