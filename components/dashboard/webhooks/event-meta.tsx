/**
 * The drawer's meta. Received, verified, forwarded and processed are four
 * INDEPENDENT states — none of them implies another — so they are drawn as a
 * directed pipeline whose connectors carry DIRECTION (PayPal → PayPal Emulator →
 * your app), never a propagated status: a delivery PayPal Emulator refused to forward
 * can still be signed, stored and applied, and the strip must not read as a
 * single flow that failed or succeeded together.
 */

import type { WebhookEvent, WebhookDeliveryStatus } from "@/types";
import { InspectJourneyLink } from "@/components/dashboard/inspect-journey-link";
import { ButtonLink } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { SectionLabel } from "@/components/ui/section-label";
import { fmtDateTimeShort } from "@/lib/format";
import {
  FAULT_CASES,
  FORWARD_BLOCK_REASONS,
  PROCESSED_REASONS,
  VERIFICATION_FAILURE_TEXT,
} from "@/lib/webhook-policy";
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
 *   failed   the stage itself judged badly (signature failed, handler
 *            errored, PayPal Emulator's own apply threw)
 *   blocked  PayPal Emulator refused — a policy decision, not a handler failure
 *   pending  waiting on an answer that has not arrived
 *   none     over, or never ran, with nothing to grade
 */
type StageOutcome = "ok" | "failed" | "blocked" | "pending" | "none";

interface PipelineStage {
  name: "Received" | "Verified" | "Forwarded" | "Processed";
  /**
   * Which leg of the transfer this stage sits on, in the vocabulary the
   * transfer union uses (`direction: inbound | outbound`). `null` for the
   * two PayPal Emulator-internal steps, which move no payload.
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
    case "paypal-emulator-signed":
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
      route: "PayPal → PayPal Emulator",
      verdict: fmtDateTimeShort(event.timestamp),
      outcome: "ok",
    },
    {
      name: "Verified",
      direction: null,
      route: "PayPal Emulator check",
      verdict: chip.label,
      outcome: verificationOutcome(event),
    },
    {
      name: "Forwarded",
      direction: "outbound",
      route: "PayPal Emulator → your app",
      verdict: event.status,
      outcome: forwardOutcome(event.status),
      hint:
        event.status === "BLOCKED"
          ? "PayPal Emulator refused to forward this delivery: it did not pass signature verification."
          : undefined,
    },
    {
      name: "Processed",
      direction: null,
      route: "PayPal Emulator data",
      verdict:
        event.processed === true
          ? "Applied"
          : event.processed === false
            ? event.processedReason === "failed"
              ? "Apply failed"
              : "Not applied"
            : "History unavailable",
      outcome:
        event.processed === true
          ? "ok"
          : event.processedReason === "failed"
            ? "failed"
            : "none",
      hint:
        event.processed === true
          ? "PayPal Emulator applied this event to its own tables."
          : event.processed === false
            ? // A row with no reason is one PayPal Emulator never tried to apply, or
              // one recorded before reasons were (#876).
              event.processedReason
              ? PROCESSED_REASONS[event.processedReason]
              : "PayPal Emulator did not apply this event to its own tables: it only acts on events PayPal confirmed, or that it fetched itself."
            : "This event predates PayPal Emulator tracking whether it applied events, and the code that stored it swallowed processing errors, so neither answer can be claimed.",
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
      className="col-span-2 grid gap-2 sm:grid-cols-2 xl:grid-cols-4"
    >
      {stagesFor(event).map((stage, i) => (
        <li key={stage.name} className="relative min-w-0">
          {i > 0 && (
            <span
              aria-hidden
              className="absolute -left-3 top-1/2 z-10 hidden -translate-y-1/2 rounded-full bg-zinc-950 px-1 text-zinc-500 xl:block"
            >
              →
            </span>
          )}
          <div
            className="h-full min-h-28 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-3"
            title={stage.hint}
          >
            <p className="flex items-center gap-2 text-sm font-medium text-zinc-200">
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${OUTCOME_DOT[stage.outcome]} ${
                  stage.outcome === "pending"
                    ? "animate-pulse motion-reduce:animate-none"
                    : ""
                }`}
              />
              <span>
                {i + 1}. {stage.name}
              </span>
            </p>
            <p className="mt-2 text-xs text-zinc-400">{stage.route}</p>
            <p
              key={stage.verdict}
              className={`mt-2 break-words font-mono text-sm font-medium leading-5 transition-[background-color,border-color,box-shadow,transform] duration-[1200ms] ease-out starting:translate-y-1 motion-reduce:transition-none ${OUTCOME_TEXT[stage.outcome]}`}
            >
              {stage.verdict}
            </p>
          </div>
        </li>
      ))}
    </ol>
  );
}

// ─── The developer's handler (#1268) ─────────────────────────────────────────

/** Where verifying a delivery, both ways, is explained. */
const VERIFY_DOCS = "/docs/webhooks#signature-verification-real-even-offline";

/**
 * What PayPal Emulator saw the developer's handler do about this delivery's
 * signature. The Signature block above is PayPal Emulator's own verdict;
 * this one is the handler's, and says so. Status is in the words; the hue
 * only repeats it.
 */
function HandlerVerificationBlock({ event }: { event: WebhookEvent }) {
  const stamp = event.handlerVerification ?? null;
  const lines: { text: string; className: string }[] = [];
  let docsLink = false;
  if (stamp?.state === "verified") {
    lines.push({
      text: `Verified by your handler: verify-webhook-signature answered SUCCESS at ${fmtDateTimeShort(stamp.at)}.`,
      className: "text-green-300",
    });
  } else if (stamp?.state === "failed") {
    lines.push(
      {
        text: `Your handler's verify-webhook-signature call answered FAILURE at ${fmtDateTimeShort(stamp.at)}.`,
        className: "text-red-300",
      },
      {
        text: stamp.reason
          ? VERIFICATION_FAILURE_TEXT[stamp.reason]
          : "PayPal gives no reason.",
        className: "text-zinc-300",
      },
    );
  } else if (stamp?.state === "self-verified") {
    lines.push({
      text: "Your handler fetched the signing certificate while this delivery was in flight, so it verifies signatures itself.",
      className: "text-green-300",
    });
  } else if (event.certFetchedAt && event.status === "DELIVERED") {
    lines.push({
      text: `Your handler fetched the signing certificate at ${fmtDateTimeShort(event.certFetchedAt)}. PayPal Emulator cannot see a self-check on each delivery.`,
      className: "text-zinc-300",
    });
  } else {
    lines.push({
      text: "No verification by your handler seen yet.",
      className: "text-zinc-300",
    });
    docsLink = true;
  }
  return (
    <div
      className="col-span-2 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5"
      data-testid="handler-verification"
    >
      <p className="text-xs text-zinc-400">Your handler</p>
      {lines.map((line) => (
        <p key={line.text} className={`mt-1 text-xs ${line.className}`}>
          {line.text}
        </p>
      ))}
      {docsLink && (
        <p className="mt-1 text-xs text-blue-400">
          <ButtonLink
            href={VERIFY_DOCS}
            variant="link"
            className="hover:text-blue-300"
          >
            Read how to verify a delivery
          </ButtonLink>
        </p>
      )}
    </div>
  );
}

// ─── Meta grid ────────────────────────────────────────────────────────────────

export function EventMeta({ event }: { event: WebhookEvent }) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <DeliveryPipeline event={event} />

      <div className="col-span-2 grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(10rem,1fr)]">
        <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
          <p className="text-xs text-zinc-400">Resources</p>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            {event.resourceId ? (
              <div className="rounded border border-zinc-800 bg-zinc-950/60 p-2">
                <SectionLabel
                  as="p"
                  className="text-[10px] font-normal tracking-wide"
                >
                  {event.resourceType || "Resource"}
                </SectionLabel>
                <div className="mt-1 flex min-w-0 items-center gap-2">
                  <p className="min-w-0 truncate font-mono text-xs text-zinc-300">
                    {event.resourceId}
                  </p>
                  <CopyButton
                    text={event.resourceId}
                    label="Copy resource ID"
                  />
                </div>
                <InspectJourneyLink
                  id={event.resourceId}
                  className="mt-1.5 text-xs"
                />
              </div>
            ) : null}
            {event.relatedOrderId && (
              <div className="rounded border border-zinc-800 bg-zinc-950/60 p-2">
                <SectionLabel
                  as="p"
                  className="text-[10px] font-normal tracking-wide"
                >
                  Order
                </SectionLabel>
                <div className="mt-1 flex min-w-0 items-center gap-2">
                  <p className="min-w-0 truncate font-mono text-xs text-zinc-300">
                    {event.relatedOrderId}
                  </p>
                  <CopyButton
                    text={event.relatedOrderId}
                    label="Copy order ID"
                  />
                </div>
                <InspectJourneyLink
                  id={event.relatedOrderId}
                  className="mt-1.5 text-xs"
                />
              </div>
            )}
            {event.relatedSubscriptionId && (
              <div className="rounded border border-zinc-800 bg-zinc-950/60 p-2">
                <SectionLabel
                  as="p"
                  className="text-[10px] font-normal tracking-wide"
                >
                  Subscription
                </SectionLabel>
                <div className="mt-1 flex min-w-0 items-center gap-2">
                  <p className="min-w-0 truncate font-mono text-xs text-zinc-300">
                    {event.relatedSubscriptionId}
                  </p>
                  <CopyButton
                    text={event.relatedSubscriptionId}
                    label="Copy subscription ID"
                  />
                </div>
                <InspectJourneyLink
                  id={event.relatedSubscriptionId}
                  className="mt-1.5 text-xs"
                />
              </div>
            )}
          </div>
        </div>

        <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
          <p className="text-xs text-zinc-400">Retries</p>
          <p
            className={`mt-2 font-mono text-lg font-medium ${event.retries > 0 ? "text-amber-400" : "text-zinc-300"}`}
          >
            {event.retries}
          </p>
          <p className="mt-1 text-xs text-zinc-400">
            {event.retries === 1 ? "retry recorded" : "retries recorded"}
          </p>
        </div>
      </div>

      <div className="col-span-2 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
        <p className="text-xs text-zinc-400">Signature</p>
        <p className={`mt-1 text-xs ${verificationChip(event).className}`}>
          {verificationDetail(event)}
        </p>
      </div>

      <HandlerVerificationBlock event={event} />

      {/* The stage's hint is a tooltip, which a keyboard or a screen reader
          never reaches, so a recorded reason is also written out here, as
          the signature's detail is above (#876). */}
      {event.processed === false && event.processedReason && (
        <div
          className={`col-span-2 rounded-lg border px-3 py-2.5 ${
            event.processedReason === "failed"
              ? "border-red-900 bg-red-950/30"
              : "border-zinc-800 bg-zinc-900"
          }`}
          data-testid="processing-outcome"
        >
          <p className="text-xs text-zinc-400">Processing</p>
          <p
            className={`mt-1 text-xs ${
              event.processedReason === "failed"
                ? "text-red-300"
                : "text-zinc-300"
            }`}
          >
            {PROCESSED_REASONS[event.processedReason]}
          </p>
        </div>
      )}

      {event.faultCase && (
        <div
          className="col-span-2 rounded-lg border border-sky-900 bg-sky-950/30 px-3 py-2.5"
          data-testid="fault-case"
        >
          <p className="text-xs font-medium text-sky-300">
            PayPal Emulator-generated test: {FAULT_CASES[event.faultCase].label}
          </p>
          <p className="mt-1 text-xs text-sky-200/80">
            {FAULT_CASES[event.faultCase].detail}
          </p>
        </div>
      )}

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
              : event.faultCase
                ? "Sent despite failing verification"
                : "Forwarded despite failing verification"}
          </p>
          {event.faultCase && event.status !== "BLOCKED" ? (
            // FORWARD_BLOCK_REASONS says the delivery was held back, which
            // is the policy's verdict but not what happened to this one. A
            // fault case can only carry a block reason when its signature
            // failed (decideFaultForward), so the sentence names that.
            <p className="mt-1 text-xs text-orange-200/80">
              PayPal Emulator&apos;s forward policy refuses a delivery whose
              signature fails verification. This test sends it anyway, because
              your handler&apos;s refusal is what it tests.
            </p>
          ) : (
            <p className="mt-1 text-xs text-orange-200/80">
              {FORWARD_BLOCK_REASONS[event.blockReason]}
            </p>
          )}
          {event.status !== "BLOCKED" && !event.faultCase && (
            <p className="mt-1 text-xs text-red-300">
              Relayed because PAYPAL_EMULATOR_FORWARD_UNVERIFIED=true. Unset it
              to restore the fail-closed default.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
