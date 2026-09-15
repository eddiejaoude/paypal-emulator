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
    // Names the two buttons this hook stands behind, Process batch (:59) and
    // Complete batch (:75), rather than inventing a verb (#415 review).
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
      <Button
        onClick={() =>
          run("Batch processing", () => processPayoutBatchAction(batchId))
        }
        disabled={isPending}
        title="PayPal starts processing the batch — PENDING becomes PROCESSING (or DENIED, for a .19 amount)"
        variant="primary"
        size="sm"
      >
        Process batch
      </Button>
    );
  }

  if (status === "PROCESSING") {
    return (
      <Button
        onClick={() =>
          run("Batch complete", () => completePayoutBatchAction(batchId))
        }
        disabled={isPending}
        title="Settle every item and close the batch — each item fires its own event, then PAYMENT.PAYOUTSBATCH.SUCCESS"
        variant="primary"
        size="sm"
      >
        Complete batch
      </Button>
    );
  }

  return <span className="text-[11px] text-zinc-400">—</span>;
}

/**
 * The one action a payout ITEM has: cancelling an unclaimed one, which
 * returns the money to the sender. Every other item state is terminal — a
 * succeeded payout is in someone else's account.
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
