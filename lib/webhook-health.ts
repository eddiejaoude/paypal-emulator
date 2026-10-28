/**
 * One definition of "is my webhook handler working?".
 *
 * Four surfaces answer that question — the Overview stat, the Webhooks page
 * event-feed rate, the handler-coverage rail and the Health check — and they
 * each used to compute it differently, so a clean offline run could report
 * 75%, 92%, "0 of 20 covered · 11 critical gaps" and "Failing" at the same
 * time. This module is the single answer they all call.
 *
 * The definition:
 *
 *   1. Seeded sample deliveries (MOCK-RCV-*) never count. Their outcomes are
 *      fixtures written into lib/sample-events, so counting them measures the
 *      seeder rather than the developer's handler. Emulator- and
 *      simulator-fired deliveries (WH-MOCK-*) DO count: those are real POSTs
 *      to the forward target. This is the same exclusion getCoverageStats()
 *      applies in SQL, so the rate and the coverage rail are computed over
 *      the same rows.
 *   2. Success = PayPal Emulator forwarded the delivery AND the handler returned 2xx.
 *      Nothing else counts as acceptance.
 *   3. The rate is measured only over deliveries PayPal Emulator actually OFFERED to
 *      the handler. A delivery the forward policy refused, or one that had
 *      nowhere to go, is not evidence about the handler either way.
 *   4. With no real delivery to measure there is no rate: `null`, which every
 *      surface renders as NO_REAL_DELIVERIES rather than 0% or a failure.
 *   5. A Test Lab fault case (#359) never counts either. It is built to be
 *      refused or cut off, so a handler that does the right thing with it
 *      would read as failing. Same exclusion as getCoverageStats().
 */

import { MOCK_EVENT_ID_PREFIX } from "@/lib/sample-ids";
import type { WebhookDeliveryAttempt, WebhookEvent } from "@/types";

/** True for seeded sample events (not real deliveries). */
export function isMockEvent(event: { id: string }): boolean {
  return event.id.startsWith(MOCK_EVENT_ID_PREFIX);
}

/**
 * The word every row-level surface marks a seeded sample with. "sample" is
 * the agreed term (#186), the same one the feed's "13 seeded samples" uses.
 */
export const SAMPLE_LABEL = "sample";

/** What the sample marker means, true of every seeded row whatever happened to it. */
export const SAMPLE_EXPLANATION =
  "Seeded sample from PayPal Emulator's sample data. It never counts toward handler acceptance.";

/**
 * What a seeded row's delivery status means while it is untouched (see
 * isUntouchedSample). Replaces the status's general sentence, which claims
 * PayPal Emulator forwarded the event to an endpoint that answered.
 */
export const SAMPLE_ATTEMPT_EXPLANATION =
  "Seeded sample: this forwarding attempt is a fixture. Nothing was sent to your handler.";

/**
 * True for a seeded sample whose every forwarding attempt is one the seeder
 * wrote (lib/sample-events). Those carry no `trigger`; every attempt PayPal Emulator
 * really sends does, because lib/forward.ts stamps it on the way out. A
 * seeded row can still gain a real attempt: Retry forward re-sends it to the
 * forward target once one is set, and then "nothing was sent" is false.
 */
export function isUntouchedSample(event: {
  id: string;
  attempts: readonly Pick<WebhookDeliveryAttempt, "trigger">[];
}): boolean {
  return isMockEvent(event) && event.attempts.every((a) => !a.trigger);
}

/**
 * What the definition needs to know about one delivery. PayPal Emulator holds
 * deliveries in two shapes — the stored ReceivedEvent and the UI's
 * WebhookEvent — so both are mapped onto this before being counted.
 */
export interface DeliveryOutcome {
  /** Transmission id — the only thing that tells a seeded sample apart. */
  id: string;
  /** The handler returned 2xx. */
  accepted: boolean;
  /** PayPal Emulator made at least one forward attempt. */
  attempted: boolean;
  /** The forward policy refused to relay it — the handler never saw it. */
  refused: boolean;
  /** A deliberate Test Lab fault case, not evidence about the handler. */
  faultCase: boolean;
}

/**
 * Map a stored event onto the shared delivery facts. Typed structurally on
 * ReceivedEvent's shape so this module stays free of the (server-only)
 * store and can be read in the browser too.
 */
export function outcomeOfStored(e: {
  id: string;
  forwarded: boolean;
  attempts: readonly unknown[];
  forwardBlockReason?: string | null;
  faultCase?: string | null;
}): DeliveryOutcome {
  return {
    id: e.id,
    accepted: e.forwarded,
    attempted: e.attempts.length > 0,
    refused: Boolean(e.forwardBlockReason) && e.attempts.length === 0,
    faultCase: Boolean(e.faultCase),
  };
}

/**
 * Map a UI event onto the shared delivery facts. `status` already folds the
 * four independent facts into one presented outcome (see toWebhookEvent), and
 * BLOCKED is exactly "refused before any attempt".
 */
export function outcomeOfWebhookEvent(
  e: Pick<WebhookEvent, "id" | "status" | "faultCase">,
): DeliveryOutcome {
  return {
    id: e.id,
    accepted: e.status === "DELIVERED",
    attempted: e.status === "DELIVERED" || e.status === "FAILED",
    refused: e.status === "BLOCKED",
    faultCase: Boolean(e.faultCase),
  };
}

export interface WebhookHealth {
  /** Real deliveries in the window (seeded samples already dropped). */
  considered: number;
  /** Seeded sample deliveries skipped — why `considered` can be 0. */
  skippedSeeded: number;
  /** Real deliveries PayPal Emulator offered to the handler. */
  attempted: number;
  /** Of those, the ones the handler accepted (2xx). */
  accepted: number;
  /** Of those, the ones it did not accept. */
  rejected: number;
  /** Real deliveries the forward policy refused; never reached the handler. */
  refused: number;
  /** accepted ÷ attempted, whole percent — null when nothing was offered. */
  rate: number | null;
}

/** What every surface says when there is no real delivery to measure. */
export const NO_REAL_DELIVERIES = "No real deliveries yet";

/**
 * How many real deliveries "recent" means. One number for every surface: two
 * windows would put two different percentages on screen again, which is the
 * same bug as two different predicates.
 */
export const WEBHOOK_HEALTH_WINDOW = 30;

/**
 * Handler acceptance over the most recent real deliveries.
 *
 * `window` caps how many REAL deliveries are considered, and is applied
 * AFTER the seeded samples are dropped — filtering afterwards would let
 * fixtures eat the window and undercount the developer's own deliveries.
 * Pass the newest deliveries first; omit `window` to consider all of them.
 */
export function webhookHealth(
  deliveries: readonly DeliveryOutcome[],
  window?: number,
): WebhookHealth {
  let considered = 0;
  let skippedSeeded = 0;
  let attempted = 0;
  let accepted = 0;
  let refused = 0;

  for (const d of deliveries) {
    // Counted over the whole input, not just the window: it is the reason
    // `considered` can be 0 on a freshly seeded install.
    if (isMockEvent(d)) {
      skippedSeeded++;
      continue;
    }
    // Before the window, like the samples: a burst of fault tests must not
    // push the developer's real deliveries out of it.
    if (d.faultCase) continue;
    if (window != null && considered >= window) continue;
    considered++;
    // Acceptance is only ever counted inside an attempt, so `rejected` can
    // never come out negative however odd a stored row looks.
    if (d.attempted) {
      attempted++;
      if (d.accepted) accepted++;
    }
    if (d.refused) refused++;
  }

  return {
    considered,
    skippedSeeded,
    attempted,
    accepted,
    rejected: attempted - accepted,
    refused,
    rate: attempted > 0 ? Math.round((accepted / attempted) * 100) : null,
  };
}
