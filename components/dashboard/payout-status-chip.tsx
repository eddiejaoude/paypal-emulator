import type { PayoutBatchStatus, PayoutItemStatus } from "@/types";

/**
 * Batch and item statuses, coloured by what they mean for the money. Amber is
 * "in flight", green is "landed", red is "refused", and grey is "came back".
 *
 * The two chips are separate because a batch's SUCCESS and an item's SUCCESS
 * are different claims: PayPal closes a batch SUCCESS even when items inside
 * it failed, and colouring them from one table would hide exactly that.
 */
const BATCH_CHIP: Record<
  PayoutBatchStatus,
  { className: string; title: string }
> = {
  PENDING: {
    className: "border-zinc-700 bg-zinc-800/60 text-zinc-300",
    title: "Accepted by PayPal's preliminary checks, not processing yet",
  },
  PROCESSING: {
    className: "border-amber-900/50 bg-amber-950/40 text-amber-400",
    title: "PayPal is paying the items out",
  },
  SUCCESS: {
    className: "border-green-900/50 bg-green-950/40 text-green-400",
    title:
      "The batch finished — check each ITEM: a batch can succeed with failed or unclaimed items in it",
  },
  DENIED: {
    className: "border-red-900/50 bg-red-950/40 text-red-400",
    title: "Refused outright — nothing was paid",
  },
};

const ITEM_CHIP: Record<
  PayoutItemStatus,
  { className: string; title: string }
> = {
  PENDING: {
    className: "border-zinc-700 bg-zinc-800/60 text-zinc-300",
    title: "Submitted, not processed yet",
  },
  SUCCESS: {
    className: "border-green-900/50 bg-green-950/40 text-green-400",
    title: "Funds credited to the recipient",
  },
  FAILED: {
    className: "border-red-900/50 bg-red-950/40 text-red-400",
    title: "Failed — the money stayed with you",
  },
  BLOCKED: {
    className: "border-red-900/50 bg-red-950/40 text-red-400",
    title: "PayPal blocked this payout",
  },
  UNCLAIMED: {
    className: "border-amber-900/50 bg-amber-950/40 text-amber-400",
    title:
      "The recipient has no PayPal account yet — 30 days to claim it, then it returns to you",
  },
  RETURNED: {
    className: "border-zinc-700 bg-zinc-800/60 text-zinc-400",
    title: "Returned to you — cancelled, or never claimed",
  },
};

export function PayoutBatchStatusChip({
  status,
}: {
  status: PayoutBatchStatus;
}) {
  const chip = BATCH_CHIP[status];
  return (
    <span
      className={`rounded border px-2 py-0.5 text-[11px] font-medium ${chip.className}`}
      title={chip.title}
    >
      {status}
    </span>
  );
}

export function PayoutItemStatusChip({ status }: { status: PayoutItemStatus }) {
  const chip = ITEM_CHIP[status];
  return (
    <span
      className={`rounded border px-2 py-0.5 text-[11px] font-medium ${chip.className}`}
      title={chip.title}
    >
      {status}
    </span>
  );
}
