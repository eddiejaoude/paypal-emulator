"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  approveSubscriber,
  suspendSubscriber,
  cancelSubscriber,
  reactivateSubscriber,
  fireRenewal,
  failNextPayment,
  type SubscriberActionResult,
} from "@/app/actions/subscription";
import type { SubscriptionStatus } from "@/types";

interface Props {
  subscriptionId: string;
  status: SubscriptionStatus;
  /** Offline mode enables the time-travel simulations. */
  offline: boolean;
}

const BTN =
  "rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] text-zinc-300 transition-colors hover:bg-zinc-700 hover:text-zinc-100 disabled:cursor-wait disabled:opacity-50";
const BTN_DANGER =
  "rounded border border-red-900/50 px-2 py-1 text-[11px] text-red-400 transition-colors hover:border-red-800 hover:bg-red-950/30 disabled:cursor-wait disabled:opacity-50";

/**
 * Per-subscriber lifecycle controls. Suspend/reactivate are reversible and
 * act immediately; Cancel is terminal (on real PayPal there is no undo) so it
 * always takes a two-step confirm. Time-travel buttons only exist offline.
 */
export function SubscriberActions({ subscriptionId, status, offline }: Props) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function run(action: () => Promise<SubscriberActionResult>) {
    setError(null);
    setConfirmingCancel(false);
    startTransition(async () => {
      const result = await action();
      if (!result.success) setError(result.error ?? "Action failed");
      router.refresh();
    });
  }

  if (status === "CANCELLED") {
    return (
      <span
        className="text-[11px] text-zinc-500"
        title="Cancellation is terminal"
      >
        cancelled
      </span>
    );
  }

  if (confirmingCancel) {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <span className="text-[11px] text-red-400">Cancel — no undo?</span>
        <button
          type="button"
          onClick={() => setConfirmingCancel(false)}
          className={BTN}
        >
          Keep
        </button>
        <button
          type="button"
          onClick={() => run(() => cancelSubscriber(subscriptionId))}
          disabled={isPending}
          className={BTN_DANGER}
        >
          Yes, cancel
        </button>
      </span>
    );
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {status === "APPROVAL_PENDING" && offline && (
        <button
          type="button"
          onClick={() => run(() => approveSubscriber(subscriptionId))}
          disabled={isPending}
          title="Simulate the buyer approving: activates the subscription and fires BILLING.SUBSCRIPTION.ACTIVATED"
          className={BTN}
        >
          Approve
        </button>
      )}
      {status === "ACTIVE" && offline && (
        <>
          <button
            type="button"
            onClick={() => run(() => fireRenewal(subscriptionId))}
            disabled={isPending}
            title="Simulate the next billing cycle: fires PAYMENT.SALE.COMPLETED and advances the next billing date"
            className={BTN}
          >
            Renew now
          </button>
          <button
            type="button"
            onClick={() => run(() => failNextPayment(subscriptionId))}
            disabled={isPending}
            title="Simulate PayPal exhausting payment retries: fires BILLING.SUBSCRIPTION.PAYMENT.FAILED, then BILLING.SUBSCRIPTION.SUSPENDED"
            className={BTN}
          >
            Fail payment
          </button>
        </>
      )}
      {status === "ACTIVE" && (
        <button
          type="button"
          onClick={() => run(() => suspendSubscriber(subscriptionId))}
          disabled={isPending}
          title="Suspend billing — fires BILLING.SUBSCRIPTION.SUSPENDED. Reversible."
          className={BTN}
        >
          Suspend
        </button>
      )}
      {status === "SUSPENDED" && (
        <button
          type="button"
          onClick={() => run(() => reactivateSubscriber(subscriptionId))}
          disabled={isPending}
          title="Reactivate billing — fires BILLING.SUBSCRIPTION.ACTIVATED"
          className={BTN}
        >
          Reactivate
        </button>
      )}
      <button
        type="button"
        onClick={() => setConfirmingCancel(true)}
        disabled={isPending}
        title="Cancel the subscription — terminal, cannot be undone"
        className={BTN_DANGER}
      >
        Cancel
      </button>
      {error && (
        <span className="basis-full text-[11px] text-red-400">{error}</span>
      )}
    </span>
  );
}
