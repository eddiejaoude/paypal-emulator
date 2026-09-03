import "server-only";

/**
 * Handler coverage report — which webhook event types has the developer's
 * handler actually proven it can process?
 *
 * Studio already records every event it emits or receives, plus every
 * forward attempt and its HTTP status. This module folds that into a
 * per-type verdict against the catalogue of events a payments integration
 * must handle. "Covered" means the forward target returned 2xx at least
 * once for that type — not that a handler merely exists.
 */

import { getCoverageStats } from "@/lib/webhook-store";
import { WEBHOOK_EVENTS } from "@/types";

export type CoverageStatus =
  /** The forward target accepted (2xx) this type at least once. */
  | "covered"
  /** Deliveries were attempted but the handler never returned 2xx. */
  | "failing"
  /** Events exist but were never forwarded (no STUDIO_FORWARD_URL). */
  | "unforwarded"
  /**
   * Every delivery of this type was refused by Studio's forward policy —
   * they failed signature verification, so the handler never saw them. Not a
   * handler problem, and never counted as one.
   */
  | "blocked"
  /** No event of this type has ever been seen. */
  | "never";

export interface CoverageRow {
  type: string;
  /** Why an integration must handle this event. */
  description: string;
  /** Critical events break money-handling when missed; others are hygiene. */
  critical: boolean;
  status: CoverageStatus;
  total: number;
  accepted: number;
  attempted: number;
  /** Deliveries Studio refused to forward (failed/unverified signature). */
  blocked: number;
  lastAcceptedAt: string | null;
  /** True when the Sandbox simulator can fire this type directly. */
  simulatable: boolean;
  /** How a non-simulatable type actually arrives; null when simulatable. */
  hint: string | null;
}

/**
 * The catalogue every row is judged against — the events PayPal integrations
 * must handle, with the consequence of missing each one. Also the single
 * source of truth for the Sandbox simulator's event picker, which derives
 * from `simulatable`.
 *
 * Every name here is in PayPal's current event list (see
 * tests/unit/fixtures/paypal-event-names.txt, asserted by
 * tests/unit/coverage-catalogue.test.ts) — deprecated Billing-Agreements-only
 * names such as BILLING.SUBSCRIPTION.RE-ACTIVATED are not events a modern
 * integration can receive, so tracking them only invents a permanent gap.
 */
export type TrackedEvent = {
  type: string;
  description: string;
  critical: boolean;
} & (
  | { simulatable: true }
  /**
   * Studio cannot fire this type: PayPal (or its clock) decides when it
   * happens. The hint says how it really arrives, so a row that can never
   * leave "Never seen" explains itself instead of looking broken.
   */
  | { simulatable: false; hint: string }
);

export const TRACKED_EVENTS: readonly TrackedEvent[] = [
  {
    type: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
    description: "Money moved — fulfil the order",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.CAPTURE_DENIED,
    description:
      "Capture failed after approval — don't fulfil, notify the buyer",
    critical: true,
    simulatable: true,
  },
  {
    // Payments v2 spells a failed capture DECLINED; v1 and the marketplaces
    // table spell it DENIED. Both are live event names, so a handler that
    // switches on one and not the other silently fulfils the other's order.
    // The emulator's own decline path fires DENIED, so this one is reached
    // from the simulator (offline) or PayPal's simulate-event (sandbox).
    type: WEBHOOK_EVENTS.CAPTURE_DECLINED,
    description: "Payments v2 spelling of a failed capture — handle both",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.CAPTURE_REFUNDED,
    description: "Refund issued — revoke whatever the payment bought",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.CAPTURE_REVERSED,
    description: "PayPal took the money back — revoke access and reconcile",
    critical: true,
    simulatable: false,
    hint: "PayPal reverses the capture itself — no API call fires it",
  },
  {
    type: WEBHOOK_EVENTS.CAPTURE_PENDING,
    description: "Money not settled yet (eCheck) — do NOT fulfil on the 201",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.ORDER_APPROVED,
    description: "Buyer approved — capture server-side to complete payment",
    critical: false,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.PAYMENT_APPROVAL_REVERSED,
    description: "Approval undone before capture — never fulfil this order",
    critical: true,
    simulatable: false,
    hint: "PayPal reverses the buyer's approval — no API call fires it",
  },
  {
    type: WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
    description: "Subscription started — grant access",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.SALE_COMPLETED,
    description: "Renewal payment (via billing_agreement_id) — extend access",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED,
    description: "Renewal failed — start dunning before access lapses",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED,
    description: "Billing paused — flag the account",
    critical: false,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED,
    description: "Plan changed (revise) — re-map entitlements",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED,
    description: "Subscription ended — schedule access removal",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.SUBSCRIPTION_EXPIRED,
    description: "Term ran out — access must end with it",
    critical: true,
    simulatable: false,
    hint: "Fires when the last billing cycle completes — PayPal's clock, not an API call",
  },
  {
    type: WEBHOOK_EVENTS.AUTHORIZATION_CREATED,
    description: "Funds reserved (intent AUTHORIZE) — schedule the capture",
    critical: false,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.AUTHORIZATION_VOIDED,
    description: "Reservation released — nothing will be charged",
    critical: false,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.DISPUTE_CREATED,
    description: "Buyer opened a dispute — respond before the deadline",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.DISPUTE_UPDATED,
    description: "Dispute changed — track the lifecycle stage",
    critical: false,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.DISPUTE_RESOLVED,
    description: "Dispute settled — refund on buyer favour",
    critical: true,
    simulatable: true,
  },
];

function statusFor(stat: {
  total: number;
  accepted: number;
  attempted: number;
  blocked: number;
}): CoverageStatus {
  if (stat.accepted > 0) return "covered";
  if (stat.attempted > 0) return "failing";
  // Refused deliveries never reached the handler, so they can't be evidence
  // for or against it — say so instead of blaming a missing forward URL.
  if (stat.blocked > 0) return "blocked";
  if (stat.total > 0) return "unforwarded";
  return "never";
}

export interface CoverageReport {
  rows: CoverageRow[];
  /** Tracked types the handler has accepted at least once. */
  coveredCount: number;
  trackedCount: number;
  /** Event types seen that aren't in the tracked catalogue. */
  untracked: CoverageRow[];
}

export async function getCoverageReport(): Promise<CoverageReport> {
  const stats = await getCoverageStats();
  const byType = new Map(stats.map((s) => [s.type, s]));

  const rows: CoverageRow[] = TRACKED_EVENTS.map((tracked) => {
    const stat = byType.get(tracked.type) ?? {
      total: 0,
      accepted: 0,
      attempted: 0,
      blocked: 0,
      lastReceivedAt: null,
      lastAcceptedAt: null,
    };
    return {
      type: tracked.type,
      description: tracked.description,
      critical: tracked.critical,
      simulatable: tracked.simulatable,
      hint: tracked.simulatable ? null : tracked.hint,
      status: statusFor(stat),
      total: stat.total,
      accepted: stat.accepted,
      attempted: stat.attempted,
      blocked: stat.blocked,
      lastAcceptedAt: stat.lastAcceptedAt,
    };
  });

  const trackedTypes = new Set(TRACKED_EVENTS.map((t) => t.type));
  const untracked: CoverageRow[] = stats
    .filter((s) => !trackedTypes.has(s.type))
    .map((s) => ({
      type: s.type,
      description: "Observed event type outside Studio's tracked catalogue",
      critical: false,
      simulatable: false,
      hint: null,
      status: statusFor(s),
      total: s.total,
      accepted: s.accepted,
      attempted: s.attempted,
      blocked: s.blocked,
      lastAcceptedAt: s.lastAcceptedAt,
    }))
    .sort((a, b) => a.type.localeCompare(b.type));

  return {
    rows,
    coveredCount: rows.filter((r) => r.status === "covered").length,
    trackedCount: rows.length,
    untracked,
  };
}
