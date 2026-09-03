"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  acceptClaim,
  adjudicateDispute,
  type DisputeActionResult,
} from "@/app/actions/dispute";
import { actionMessage, useToast } from "@/components/ui/toast";

interface Props {
  disputeId: string;
  resolved: boolean;
}

const BTN =
  "rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] text-zinc-300 transition-colors hover:bg-zinc-700 hover:text-zinc-100 disabled:cursor-wait disabled:opacity-50";
const BTN_DANGER =
  "rounded border border-red-900/50 px-2 py-1 text-[11px] text-red-400 transition-colors hover:border-red-800 hover:bg-red-950/30 disabled:cursor-wait disabled:opacity-50";

/**
 * Merchant-side dispute resolutions: accept the claim (buyer wins, capture
 * refunded — confirmed, since it moves money) or settle either way via the
 * sandbox-only adjudicate endpoint.
 */
export function DisputeActions({ disputeId, resolved }: Props) {
  const router = useRouter();
  const toast = useToast();
  const [isPending, startTransition] = useTransition();
  const [confirmingAccept, setConfirmingAccept] = useState(false);

  /**
   * Every resolution reports, both ways: the outcome plus the webhook it
   * fired, since that event is what the developer's handler has to cope
   * with. `headline` says what happened; the action supplies the event name.
   */
  function run(headline: string, action: () => Promise<DisputeActionResult>) {
    setConfirmingAccept(false);
    startTransition(async () => {
      const result = await action();
      if (result.success) {
        toast.success(actionMessage(headline, result));
      } else {
        toast.error(result.error ?? "Action failed");
      }
      router.refresh();
    });
  }

  if (resolved) {
    return <span className="text-[11px] text-zinc-500">—</span>;
  }

  if (confirmingAccept) {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <span className="text-[11px] text-red-400">
          Accept — refunds the buyer?
        </span>
        <button
          type="button"
          onClick={() => setConfirmingAccept(false)}
          className={BTN}
        >
          Keep
        </button>
        <button
          type="button"
          onClick={() =>
            run("Claim accepted, buyer refunded", () => acceptClaim(disputeId))
          }
          disabled={isPending}
          className={BTN_DANGER}
        >
          Yes, accept
        </button>
      </span>
    );
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        onClick={() => setConfirmingAccept(true)}
        disabled={isPending}
        title="Accept liability — resolves in the buyer's favour and refunds the capture"
        className={BTN_DANGER}
      >
        Accept claim
      </button>
      <button
        type="button"
        onClick={() =>
          run("Settled in your favour", () =>
            adjudicateDispute(disputeId, "SELLER_FAVOR"),
          )
        }
        disabled={isPending}
        title="Sandbox-only adjudication: settle in your favour — no refund"
        className={BTN}
      >
        Win as seller
      </button>
      <button
        type="button"
        onClick={() =>
          run("Settled for the buyer", () =>
            adjudicateDispute(disputeId, "BUYER_FAVOR"),
          )
        }
        disabled={isPending}
        title="Sandbox-only adjudication: settle in the buyer's favour — refunds the capture"
        className={BTN}
      >
        Buyer wins
      </button>
    </span>
  );
}
