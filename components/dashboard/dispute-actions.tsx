"use client";

import { useState } from "react";
import {
  acceptClaim,
  adjudicateDispute,
  type DisputeActionResult,
} from "@/app/actions/dispute";
import { Button } from "@/components/ui/button";
import { actionLink, actionMessage, useToast } from "@/components/ui/toast";
import { useServerAction } from "@/components/ui/use-server-action";

interface Props {
  disputeId: string;
  resolved: boolean;
}

/**
 * Merchant-side dispute resolutions: accept the claim (buyer wins, capture
 * refunded — confirmed, since it moves money) or settle either way via the
 * sandbox-only adjudicate endpoint.
 */
export function DisputeActions({ disputeId, resolved }: Props) {
  const toast = useToast();
  const { run: runAction, isPending } = useServerAction();
  const [confirmingAccept, setConfirmingAccept] = useState(false);

  /**
   * Every resolution reports, both ways: the outcome plus the webhook it
   * fired, since that event is what the developer's handler has to cope
   * with. `headline` says what happened; the action supplies the event name
   * and the payment the resolution moved money on.
   */
  function run(headline: string, action: () => Promise<DisputeActionResult>) {
    setConfirmingAccept(false);
    runAction(action, {
      onSuccess: (result) =>
        toast.success(actionMessage(headline, result), {
          link: actionLink(result),
        }),
      onError: (message) => toast.error(message),
    });
  }

  if (resolved) {
    return <span className="text-[11px] text-zinc-400">—</span>;
  }

  if (confirmingAccept) {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <span className="text-[11px] text-red-400">
          Accept — refunds the buyer?
        </span>
        <Button
          onClick={() => setConfirmingAccept(false)}
          variant="default"
          size="sm"
        >
          Keep
        </Button>
        <Button
          onClick={() =>
            run("Claim accepted, buyer refunded", () => acceptClaim(disputeId))
          }
          disabled={isPending}
          variant="danger"
          size="sm"
        >
          Yes, accept
        </Button>
      </span>
    );
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Button
        onClick={() => setConfirmingAccept(true)}
        disabled={isPending}
        title="Accept liability — resolves in the buyer's favour and refunds the capture"
        variant="danger"
        size="sm"
      >
        Accept claim
      </Button>
      <Button
        onClick={() =>
          run("Settled in your favour", () =>
            adjudicateDispute(disputeId, "SELLER_FAVOR"),
          )
        }
        disabled={isPending}
        title="Sandbox-only adjudication: settle in your favour — no refund"
        variant="default"
        size="sm"
      >
        Win as seller
      </Button>
      <Button
        onClick={() =>
          run("Settled for the buyer", () =>
            adjudicateDispute(disputeId, "BUYER_FAVOR"),
          )
        }
        disabled={isPending}
        title="Sandbox-only adjudication: settle in the buyer's favour — refunds the capture"
        variant="default"
        size="sm"
      >
        Buyer wins
      </Button>
    </span>
  );
}
