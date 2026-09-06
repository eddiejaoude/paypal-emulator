import { chipStyles, type ChipHue } from "@/components/ui/badge";
import type { PayoutBatchStatus, PayoutItemStatus } from "@/types";

/**
 * Batch and item statuses, coloured by what they mean for the money. Amber is
 * "in flight", green is "landed", red is "refused", and grey is "came back".
 *
 * The two chips are separate because a batch's SUCCESS and an item's SUCCESS
 * are different claims: PayPal closes a batch SUCCESS even when items inside
 * it failed, and colouring them from one table would hide exactly that.
 *
 * The hues come from the shared table (#188). Note where BLOCKED lands: the
 * badge surface has a `blocked` hue, but it means "Studio refused to forward
 * this" — a policy decision of ours. PayPal blocking a payout is the payout
 * failing, which is both the right hue and the red this chip has always been.
 */
const BATCH_CHIP: Record<PayoutBatchStatus, { hue: ChipHue; title: string }> = {
  PENDING: {
    hue: "queued",
    title: "Accepted by PayPal's preliminary checks, not processing yet",
  },
  PROCESSING: {
    hue: "waiting",
    title: "PayPal is paying the items out",
  },
  SUCCESS: {
    hue: "settled",
    title:
      "The batch finished — check each ITEM: a batch can succeed with failed or unclaimed items in it",
  },
  DENIED: {
    hue: "failed",
    title: "Refused outright — nothing was paid",
  },
};

const ITEM_CHIP: Record<PayoutItemStatus, { hue: ChipHue; title: string }> = {
  PENDING: {
    hue: "queued",
    title: "Submitted, not processed yet",
  },
  SUCCESS: {
    hue: "settled",
    title: "Funds credited to the recipient",
  },
  FAILED: {
    hue: "failed",
    title: "Failed — the money stayed with you",
  },
  BLOCKED: {
    hue: "failed",
    title: "PayPal blocked this payout",
  },
  UNCLAIMED: {
    hue: "waiting",
    title:
      "The recipient has no PayPal account yet — 30 days to claim it, then it returns to you",
  },
  RETURNED: {
    hue: "inert",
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
      className={`rounded border px-2 py-0.5 text-[11px] font-medium ${chipStyles[chip.hue]}`}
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
      className={`rounded border px-2 py-0.5 text-[11px] font-medium ${chipStyles[chip.hue]}`}
      title={chip.title}
    >
      {status}
    </span>
  );
}
