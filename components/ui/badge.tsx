import type {
  PaymentStatus,
  SubscriptionStatus,
  WebhookDeliveryStatus,
  PlanStatus,
} from "@/types";

type BadgeVariant =
  | PaymentStatus
  | SubscriptionStatus
  | WebhookDeliveryStatus
  | PlanStatus;

/**
 * Hue carries the OUTCOME, never the individual status — four blues for four
 * unrelated states told a reader nothing. Statuses that share an outcome share
 * a hue and are told apart by their label, which is the status itself.
 */
export type BadgeHue =
  /** Done, and it went well. */
  | "settled"
  /** In flight — waiting on the buyer, PayPal, or settlement. */
  | "waiting"
  /** Failed or ended badly. */
  | "failed"
  /** Over, with nothing to act on. */
  | "inert"
  /** Studio refused to forward it — a policy decision, not a handler failure. */
  | "blocked"
  /**
   * Studio cannot classify the outcome: PayPal reported a status this build
   * does not document. Its own hue because the honest answer is "unknown",
   * not "fine" (settled) or "over" (inert) — see SubscriptionStatus.
   */
  | "unknown";

export const hueStyles: Record<BadgeHue, { badge: string; dot: string }> = {
  settled: {
    badge: "bg-green-950 text-green-400 border-green-900",
    dot: "bg-green-400",
  },
  waiting: {
    badge: "bg-amber-950 text-amber-400 border-amber-900",
    dot: "bg-amber-400",
  },
  failed: {
    badge: "bg-red-950 text-red-400 border-red-900",
    dot: "bg-red-400",
  },
  inert: {
    badge: "bg-zinc-800 text-zinc-400 border-zinc-700",
    dot: "bg-zinc-400",
  },
  blocked: {
    badge: "bg-orange-950 text-orange-400 border-orange-900",
    dot: "bg-orange-400",
  },
  unknown: {
    badge: "bg-violet-950 text-violet-400 border-violet-900",
    dot: "bg-violet-400",
  },
};

export const statusHues: Record<string, BadgeHue> = {
  // Payments (orders + reporting transactions)
  COMPLETED: "settled",
  // An approved order (money not captured yet) and an approved subscription
  // (buyer consented, billing starts at its start_time) are the same
  // outcome: consent given, nothing charged.
  APPROVED: "waiting",
  AUTHORIZED: "waiting", // funds held, awaiting capture
  PENDING: "waiting",
  PENDING_SETTLEMENT: "waiting", // eCheck capture still settling
  PARTIALLY_REFUNDED: "waiting", // part of the capture is still live
  DECLINED: "failed",
  REFUNDED: "inert",
  VOIDED: "inert",
  // Subscriptions
  APPROVAL_PENDING: "waiting",
  ACTIVE: "settled",
  SUSPENDED: "failed", // billing stopped mid-life; needs action to resume
  CANCELLED: "failed",
  EXPIRED: "inert", // the term ran out — terminal, nothing to act on
  // A status PayPal reports that this build does not document. Explicit, so
  // it can never be read as one Studio does understand.
  UNKNOWN: "unknown",
  INACTIVE: "inert",
  // Webhooks
  DELIVERED: "settled",
  FAILED: "failed",
  BLOCKED: "blocked",
};

interface BadgeProps {
  status: BadgeVariant;
}

export function Badge({ status }: BadgeProps) {
  const { badge, dot } = hueStyles[statusHues[status] ?? "inert"];

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-xs font-medium ${badge}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
      {status}
    </span>
  );
}
