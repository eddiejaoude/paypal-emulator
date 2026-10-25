import { chipStyles, type ChipHue } from "@/components/ui/badge";
import { Explanation } from "@/components/ui/explanation";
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
 * badge surface has a `blocked` hue, but it means "PayPal Emulator refused to forward
 * this" — a policy decision of ours. PayPal blocking a payout is the payout
 * failing, which is both the right hue and the red this chip has always been.
 */
const BATCH_CHIP: Record<
  PayoutBatchStatus,
  { hue: ChipHue; explanation: string }
> = {
  PENDING: {
    hue: "queued",
    explanation: "Accepted by PayPal's preliminary checks, not processing yet",
  },
  PROCESSING: {
    hue: "waiting",
    explanation: "PayPal is paying the items out",
  },
  SUCCESS: {
    hue: "settled",
    explanation:
      "The batch finished. Check each item because a batch can succeed with failed or unclaimed items in it.",
  },
  DENIED: {
    hue: "failed",
    explanation: "Refused outright. Nothing was paid.",
  },
};

const ITEM_CHIP: Record<
  PayoutItemStatus,
  { hue: ChipHue; explanation: string }
> = {
  PENDING: {
    hue: "queued",
    explanation: "Submitted, not processed yet",
  },
  SUCCESS: {
    hue: "settled",
    explanation: "Funds credited to the recipient",
  },
  FAILED: {
    hue: "failed",
    explanation: "Failed. The money stayed with you.",
  },
  BLOCKED: {
    hue: "failed",
    explanation: "PayPal blocked this payout",
  },
  UNCLAIMED: {
    hue: "waiting",
    explanation:
      "The recipient has no PayPal account yet. They have 30 days to claim it, then it returns to you.",
  },
  RETURNED: {
    hue: "inert",
    explanation: "Returned to you because it was cancelled or never claimed.",
  },
};

export function PayoutBatchStatusChip({
  status,
}: {
  status: PayoutBatchStatus;
}) {
  const chip = BATCH_CHIP[status];
  return (
    <Explanation
      className={`border px-2 py-0.5 text-[11px] font-medium ${chipStyles[chip.hue]}`}
      explanation={chip.explanation}
    >
      {status}
    </Explanation>
  );
}

export function PayoutItemStatusChip({ status }: { status: PayoutItemStatus }) {
  const chip = ITEM_CHIP[status];
  return (
    <Explanation
      className={`border px-2 py-0.5 text-[11px] font-medium ${chipStyles[chip.hue]}`}
      explanation={chip.explanation}
    >
      {status}
    </Explanation>
  );
}
