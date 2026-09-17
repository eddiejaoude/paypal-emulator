"use client";

import {
  cancelPayoutItemAction,
  completePayoutBatchAction,
  processPayoutBatchAction,
  type PayoutActionResult,
} from "@/app/actions/payout";
import { Button } from "@/components/ui/button";
import { actionLink, actionMessage, useToast } from "@/components/ui/toast";
import { useServerAction } from "@/components/ui/use-server-action";
import type { PayoutBatchStatus } from "@/types";

/**
 * Batch time-travel: the two steps PayPal takes on its own clock. Only the
 * step the batch's current status allows is offered — a SUCCESS or DENIED
 * batch is finished and offers nothing.
 *
 * A press here stops at the cell. The Payouts table renders this inside a row
 * that opens the batch when it is pressed (app/dashboard/payouts/page.tsx),
 * so a bare button ran its action and then navigated away from the table, two
 * things for one press (#346). Enter or Space on a button dispatches a click,
 * so this one guard covers the keyboard half as well: the row opens itself
 * only for keys it received directly (components/ui/roving-rows.tsx). Same
 * wrapper, for the same reason, as components/dashboard/payment-actions.tsx.
 */
export function PayoutBatchActions({
  batchId,
  status,
}: {
  batchId: string;
  status: PayoutBatchStatus;
}) {
  const toast = useToast();
  const { run: runAction, isPending } = useServerAction({
    // Names the Process batch and Complete batch buttons below rather than
    // inventing a verb (#415 review).
    fallbackError:
      "Studio could not process or complete that payout batch. Reload the " +
      "page to see the batch's status, then try again.",
  });

  function run(headline: string, action: () => Promise<PayoutActionResult>) {
    runAction(action, {
      onSuccess: (result) =>
        toast.success(actionMessage(headline, result), {
          link: actionLink(result),
        }),
      onError: (message) => toast.error(message),
    });
  }

  if (status === "PENDING") {
    return (
      <span
        className="inline-flex flex-wrap items-center gap-1.5"
        onClick={(e) => e.stopPropagation()}
      >
        <Button
          onClick={() =>
            run("Batch processing", () => processPayoutBatchAction(batchId))
          }
          disabled={isPending}
          title="PayPal starts processing the batch: PENDING becomes PROCESSING (or DENIED, for a .19 amount)"
          variant="primary"
          size="sm"
        >
          Process batch
        </Button>
      </span>
    );
  }

  if (status === "PROCESSING") {
    return (
      <span
        className="inline-flex flex-wrap items-center gap-1.5"
        onClick={(e) => e.stopPropagation()}
      >
        <Button
          onClick={() =>
            run("Batch complete", () => completePayoutBatchAction(batchId))
          }
          disabled={isPending}
          title="Settle every item and close the batch: each item fires its own event, then PAYMENT.PAYOUTSBATCH.SUCCESS"
          variant="primary"
          size="sm"
        >
          Complete batch
        </Button>
      </span>
    );
  }

  return <span className="text-[11px] text-zinc-400">—</span>;
}

/**
 * The one action a payout ITEM has: cancelling an unclaimed one, which
 * returns the money to the sender. Every other item state is terminal — a
 * succeeded payout is in someone else's account.
 *
 * No propagation guard, unlike the batch cell above: the items table is a
 * plain one whose rows open nothing (app/dashboard/payouts/[id]/page.tsx),
 * so a press here has no row handler to reach. Give those rows a click and
 * this cell needs the same wrapper the batch cell has.
 */
export function PayoutItemActions({
  itemId,
  status,
}: {
  itemId: string;
  status: string;
}) {
  const toast = useToast();
  const { run: runAction, isPending } = useServerAction({
    fallbackError:
      "Studio could not cancel that payout item. Reload the page to see " +
      "the item's status, then try again.",
  });

  if (status !== "UNCLAIMED") {
    return <span className="text-[11px] text-zinc-400">—</span>;
  }

  return (
    <Button
      onClick={() =>
        runAction(() => cancelPayoutItemAction(itemId), {
          onSuccess: (result) =>
            toast.success(actionMessage("Payout returned", result), {
              link: actionLink(result),
            }),
          onError: (message) => toast.error(message),
        })
      }
      disabled={isPending}
      title="Cancel the unclaimed payout — the item becomes RETURNED and the money comes back to you"
      variant="default"
      size="sm"
    >
      Cancel payout
    </Button>
  );
}
