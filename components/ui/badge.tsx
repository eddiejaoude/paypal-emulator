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

const variantStyles: Record<string, string> = {
  // Payments (orders + reporting transactions)
  COMPLETED: "bg-green-950 text-green-400 border-green-900",
  PENDING: "bg-amber-950 text-amber-400 border-amber-900",
  APPROVED: "bg-sky-950 text-sky-400 border-sky-900",
  AUTHORIZED: "bg-indigo-950 text-indigo-400 border-indigo-900",
  VOIDED: "bg-zinc-800 text-zinc-400 border-zinc-700",
  REFUNDED: "bg-blue-950 text-blue-400 border-blue-900",
  PARTIALLY_REFUNDED: "bg-cyan-950 text-cyan-400 border-cyan-900",
  PENDING_SETTLEMENT: "bg-amber-950 text-amber-400 border-amber-900",
  DECLINED: "bg-red-950 text-red-400 border-red-900",
  // Subscriptions
  APPROVAL_PENDING: "bg-sky-950 text-sky-400 border-sky-900",
  ACTIVE: "bg-green-950 text-green-400 border-green-900",
  SUSPENDED: "bg-amber-950 text-amber-400 border-amber-900",
  CANCELLED: "bg-zinc-800 text-zinc-400 border-zinc-700",
  INACTIVE: "bg-zinc-800 text-zinc-400 border-zinc-700",
  // Webhooks
  DELIVERED: "bg-green-950 text-green-400 border-green-900",
  FAILED: "bg-red-950 text-red-400 border-red-900",
  // Studio refused to forward it — a policy decision, not a handler failure.
  BLOCKED: "bg-orange-950 text-orange-400 border-orange-900",
};

const dotStyles: Record<string, string> = {
  COMPLETED: "bg-green-400",
  PENDING: "bg-amber-400",
  APPROVED: "bg-sky-400",
  AUTHORIZED: "bg-indigo-400",
  VOIDED: "bg-zinc-400",
  REFUNDED: "bg-blue-400",
  PARTIALLY_REFUNDED: "bg-cyan-400",
  PENDING_SETTLEMENT: "bg-amber-400",
  DECLINED: "bg-red-400",
  APPROVAL_PENDING: "bg-sky-400",
  ACTIVE: "bg-green-400",
  SUSPENDED: "bg-amber-400",
  CANCELLED: "bg-zinc-400",
  INACTIVE: "bg-zinc-400",
  DELIVERED: "bg-green-400",
  FAILED: "bg-red-400",
  BLOCKED: "bg-orange-400",
};

interface BadgeProps {
  status: BadgeVariant;
}

export function Badge({ status }: BadgeProps) {
  const style =
    variantStyles[status] ?? "bg-zinc-800 text-zinc-400 border-zinc-700";
  const dot = dotStyles[status] ?? "bg-zinc-400";

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-xs font-medium ${style}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
      {status}
    </span>
  );
}
