import "server-only";

/**
 * Handler coverage report — which webhook event types has the developer's
 * handler actually proven it can process?
 *
 * PayPal Emulator already records every event it emits or receives, plus every
 * forward attempt and its HTTP status. This module folds that into a
 * per-type verdict against the catalogue of events a payments integration
 * must handle. "Covered" means the forward target returned 2xx at least
 * once for that type — not that a handler merely exists. That rule, and the
 * exclusion of seeded samples behind it, is the one shared with
 * lib/webhook-health, which the Overview stat, the event-feed rate and the
 * Health check all read from.
 */

import { getCoverageStats } from "@/lib/webhook-store";
import { WEBHOOK_EVENTS } from "@/types";

export type CoverageStatus =
  /** The forward target accepted (2xx) this type at least once. */
  | "covered"
  /** Deliveries were attempted but the handler never returned 2xx. */
  | "failing"
  /** Events of this type are on file, but none was ever offered to a handler. */
  | "unforwarded"
  /**
   * Every delivery of this type was refused by PayPal Emulator's forward policy —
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
  /** Events of this type on file, seeded samples included (see statusFor). */
  seen: number;
  accepted: number;
  attempted: number;
  /** Deliveries PayPal Emulator refused to forward (failed/unverified signature). */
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
   * PayPal Emulator cannot fire this type: PayPal (or its clock) decides when it
   * happens. The hint says how it really arrives, so a row that can never
   * leave "Never seen" explains itself instead of looking broken.
   */
  | { simulatable: false; hint: string }
);

export const TRACKED_EVENTS: readonly TrackedEvent[] = [
  {
    type: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
    description: "Money moved: fulfill the order",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.CAPTURE_DENIED,
    description:
      "Capture failed after approval: don't fulfill, notify the buyer",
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
    description: "Payments v2 spelling of a failed capture: handle both",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.CAPTURE_REFUNDED,
    description: "Refund issued: revoke whatever the payment bought",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.CAPTURE_REVERSED,
    description: "PayPal took the money back: revoke access and reconcile",
    critical: true,
    simulatable: false,
    hint: "PayPal reverses the capture itself. No API call fires it",
  },
  {
    type: WEBHOOK_EVENTS.CAPTURE_PENDING,
    description: "Money not settled yet (eCheck): do NOT fulfill on the 201",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.ORDER_APPROVED,
    description: "Buyer approved: capture server-side to complete payment",
    critical: false,
    simulatable: true,
  },
  {
    // Not critical: PAYMENT.CAPTURE.COMPLETED stays the money signal. PayPal
    // documents this one for marketplaces and platforms only.
    type: WEBHOOK_EVENTS.ORDER_COMPLETED,
    description:
      "Order processed: platforms fulfill here, others on the capture",
    critical: false,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.PAYMENT_APPROVAL_REVERSED,
    description: "Approval undone before capture: never fulfill this order",
    critical: true,
    simulatable: false,
    hint: "PayPal reverses the buyer's approval. No API call fires it",
  },
  {
    type: WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
    description: "Subscription started: grant access",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.SALE_COMPLETED,
    description: "Renewal payment (via billing_agreement_id): extend access",
    critical: true,
    simulatable: true,
  },
  {
    // The refund of a renewal, and the only place a handler can learn about
    // it: the resource names the SALE, not the subscription, so a handler
    // that only knows billing_agreement_id cannot revoke anything.
    type: WEBHOOK_EVENTS.SALE_REFUNDED,
    description: "Renewal refunded: take back what that cycle paid for",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.SALE_REVERSED,
    description: "PayPal reversed a renewal: revoke access and reconcile",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.SUBSCRIPTION_PAYMENT_FAILED,
    description: "Renewal failed: start dunning before access lapses",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.SUBSCRIPTION_SUSPENDED,
    description: "Billing paused: flag the account",
    critical: false,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED,
    description: "Plan changed (revise): re-map entitlements",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED,
    description: "Subscription ended: schedule access removal",
    critical: true,
    simulatable: true,
  },
  {
    // No longer PayPal's clock alone: the emulator can now end a term (a
    // subscriber row's "Expire term" simulation), so this type is reachable
    // from the simulator too and its handler can be proven offline.
    type: WEBHOOK_EVENTS.SUBSCRIPTION_EXPIRED,
    description: "Term ran out: access must end with it",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.AUTHORIZATION_CREATED,
    description: "Funds reserved (intent AUTHORIZE): schedule the capture",
    critical: false,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.AUTHORIZATION_VOIDED,
    description: "Reservation released: nothing will be charged",
    critical: false,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.DISPUTE_CREATED,
    description: "Buyer opened a dispute: respond before the deadline",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.DISPUTE_UPDATED,
    description: "Dispute changed: track the lifecycle stage",
    critical: false,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.DISPUTE_RESOLVED,
    description: "Dispute settled: refund on buyer favor",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.INVOICE_CREATED,
    description: "Invoice drafted: record it before it is sent",
    critical: false,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.INVOICE_UPDATED,
    description: "Invoice rewritten: re-read the amount before chasing it",
    critical: false,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.INVOICE_PAID,
    description:
      "Invoice paid or PARTIALLY paid: read due_amount, never assume settled",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.INVOICE_CANCELLED,
    description: "Invoice withdrawn: stop chasing it",
    critical: false,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.PAYOUTSBATCH_PROCESSING,
    description: "Payout batch accepted and moving: do not pay twice",
    critical: false,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.PAYOUTSBATCH_SUCCESS,
    description:
      "Batch finished: check each ITEM; success does not mean all paid",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.PAYOUTSBATCH_DENIED,
    description: "Batch refused outright: nothing was paid, retry nothing",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.PAYOUTS_ITEM_SUCCEEDED,
    description: "Payout landed: credit the recipient's ledger",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.PAYOUTS_ITEM_FAILED,
    description: "Payout failed: the money stayed with you; re-pay it",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.PAYOUTS_ITEM_UNCLAIMED,
    description:
      "Recipient has no PayPal account yet: 30 days to claim, then returned",
    critical: true,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.PAYOUTS_ITEM_BLOCKED,
    description: "PayPal blocked this payout: do not retry it blindly",
    critical: false,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.PAYOUTS_ITEM_CANCELED,
    description: "Unclaimed payout cancelled: the money came back to you",
    critical: false,
    simulatable: true,
  },
  {
    type: WEBHOOK_EVENTS.VAULT_PAYMENT_TOKEN_CREATED,
    description:
      "A payment method was saved: store the token id against the customer",
    critical: true,
    simulatable: true,
  },
  {
    // The event a subscription business cannot ignore: the buyer removed the
    // instrument, so the next off-session charge will fail. A handler that
    // only reads its own database keeps charging a token PayPal has already
    // forgotten.
    type: WEBHOOK_EVENTS.VAULT_PAYMENT_TOKEN_DELETED,
    description: "Saved method gone: stop charging that token and ask again",
    critical: true,
    simulatable: true,
  },
];

/**
 * Short label for an event type, used by the coverage strip's chips: the type
 * without its PayPal family prefix — `PAYMENT.CAPTURE.COMPLETED` becomes
 * `CAPTURE.COMPLETED`. The prefix is the only part the catalogue repeats, so
 * dropping it is what lets 20 chips sit in a strip above the event feed
 * instead of a column beside it, and the short form still names exactly one
 * event type (held by tests/unit/coverage-catalogue.test.ts). The full type
 * stays in the chip's tooltip, link name and `data-type`.
 */
export function coverageChipLabel(type: string): string {
  const parts = type.split(".");
  return parts.length > 2 ? parts.slice(1).join(".") : type;
}

/**
 * Verdict for one event type, from two deliberately different counts:
 *
 *   • What has the handler PROVEN? — judged only on REAL deliveries
 *     (`accepted`/`attempted`/`blocked`), because seeded samples carry
 *     outcomes baked into lib/sample-events and would otherwise let a
 *     fixture mark a type covered. Same exclusion as lib/webhook-health.
 *   • Has PayPal Emulator ever HELD an event of this type? — judged on `seen`, which
 *     counts seeded samples too. Receipt has no handler in it: a payload on
 *     file is a payload on file. Judging this on real events alone made
 *     "unforwarded" unreachable in the state that needs it most — offline
 *     with no forward target, where every stored event is a seeded sample,
 *     so every row read "Never seen" and pointed at a simulator that also
 *     needs a forward target (#30).
 *
 * So "unforwarded" means: PayPal Emulator holds events of this type and never managed
 * to offer one to a handler. With no PAYPAL_EMULATOR_FORWARD_URL the panel replaces
 * the rows with a single zero-state, so a reader only meets this verdict
 * when a forward target exists and these particular events predate it.
 */
function statusFor(stat: {
  seen: number;
  accepted: number;
  attempted: number;
  blocked: number;
}): CoverageStatus {
  if (stat.accepted > 0) return "covered";
  if (stat.attempted > 0) return "failing";
  // Refused deliveries never reached the handler, so they can't be evidence
  // for or against it — say so instead of blaming a missing forward URL.
  if (stat.blocked > 0) return "blocked";
  if (stat.seen > 0) return "unforwarded";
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
      seen: 0,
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
      seen: stat.seen,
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
      description:
        "Observed event type outside PayPal Emulator's tracked catalog",
      critical: false,
      simulatable: false,
      hint: null,
      status: statusFor(s),
      seen: s.seen,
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
