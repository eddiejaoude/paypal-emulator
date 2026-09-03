"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  approveSubscriber,
  reviseSubscriber,
  suspendSubscriber,
  cancelSubscriber,
  reactivateSubscriber,
  fireRenewal,
  advanceCycles,
  failNextPayment,
  endTrialNow,
  type SubscriberActionResult,
} from "@/app/actions/subscription";
import type { SubscriptionStatus } from "@/types";
import { actionMessage, useToast } from "@/components/ui/toast";

interface PlanOption {
  id: string;
  name: string;
  price: number;
  currency: string;
}

interface Props {
  subscriptionId: string;
  status: SubscriptionStatus;
  /** The subscriber's current plan — excluded from the change-plan picker. */
  planId: string;
  /** Active plans the subscription could move to. */
  plans: PlanOption[];
  /** Set while the subscription is in its trial period. */
  inTrial?: boolean;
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
export function SubscriberActions({
  subscriptionId,
  status,
  planId,
  plans,
  inTrial = false,
  offline,
}: Props) {
  const router = useRouter();
  const toast = useToast();
  const [isPending, startTransition] = useTransition();
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [changingPlan, setChangingPlan] = useState(false);
  const [selectedPlan, setSelectedPlan] = useState("");
  /** Set after a successful revise — the buyer-consent step. */
  const [approveLink, setApproveLink] = useState<string | null>(null);
  // A new planId from the server means the revise landed (the buyer approved
  // in the overlay and the page refreshed) — the consent link is consumed.
  // Client state survives router.refresh(), so reconcile it here.
  const [seenPlanId, setSeenPlanId] = useState(planId);
  if (planId !== seenPlanId) {
    setSeenPlanId(planId);
    setApproveLink(null);
  }
  const planOptions = plans.filter((p) => p.id !== planId);

  function requestPlanChange() {
    setChangingPlan(false);
    startTransition(async () => {
      const result = await reviseSubscriber(subscriptionId, selectedPlan);
      if (!result.success) {
        toast.error(result.error ?? "Plan change failed");
      } else {
        setApproveLink(result.approveUrl ?? null);
        // Deliberately no event name: nothing has changed yet. Revise only
        // produces BILLING.SUBSCRIPTION.UPDATED once the buyer approves.
        toast.success(
          "Plan change requested — the buyer must approve it before BILLING.SUBSCRIPTION.UPDATED fires",
        );
      }
      router.refresh();
    });
  }

  /**
   * Every lifecycle and time-travel action reports, both ways: the row's new
   * status never says which webhook the developer's handler just received,
   * and that event is the entire point of the button. `headline` says what
   * happened; the action supplies the event name and the new billing date.
   */
  function run(
    headline: string,
    action: () => Promise<SubscriberActionResult>,
  ) {
    setConfirmingCancel(false);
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

  if (status === "CANCELLED") {
    return (
      <span
        className="text-[11px] text-zinc-400"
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
          onClick={() =>
            run("Subscription cancelled", () =>
              cancelSubscriber(subscriptionId),
            )
          }
          disabled={isPending}
          className={BTN_DANGER}
        >
          Yes, cancel
        </button>
      </span>
    );
  }

  if (changingPlan) {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <select
          value={selectedPlan}
          onChange={(e) => setSelectedPlan(e.target.value)}
          aria-label="New plan"
          className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-200 focus:outline-none"
        >
          {planOptions.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => setChangingPlan(false)}
          className={BTN}
        >
          Keep
        </button>
        <button
          type="button"
          onClick={requestPlanChange}
          disabled={isPending || !selectedPlan}
          className={BTN}
        >
          Request change
        </button>
      </span>
    );
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {approveLink && (
        <Link
          href={approveLink}
          className="rounded border border-sky-900/60 bg-sky-950/30 px-2 py-1 text-[11px] text-sky-400 transition-colors hover:bg-sky-950/50"
          title="The plan does not change until the buyer approves — open the approval page"
        >
          Approve change →
        </Link>
      )}
      {status === "APPROVAL_PENDING" && offline && (
        <button
          type="button"
          onClick={() =>
            run("Buyer approval simulated", () =>
              approveSubscriber(subscriptionId),
            )
          }
          disabled={isPending}
          title="Simulate the buyer approving: activates the subscription and fires BILLING.SUBSCRIPTION.ACTIVATED"
          className={BTN}
        >
          Approve
        </button>
      )}
      {status === "ACTIVE" && offline && (
        <>
          {inTrial ? (
            <button
              type="button"
              onClick={() =>
                run("Trial ended, first real payment billed", () =>
                  endTrialNow(subscriptionId),
                )
              }
              disabled={isPending}
              title="Jump to the trial's end: the first real PAYMENT.SALE.COMPLETED fires at the plan's regular price"
              className={BTN}
            >
              End trial
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() =>
                  run("Renewal fired", () => fireRenewal(subscriptionId))
                }
                disabled={isPending}
                title="Simulate the next billing cycle: fires PAYMENT.SALE.COMPLETED and advances the next billing date"
                className={BTN}
              >
                Renew now
              </button>
              <button
                type="button"
                onClick={() =>
                  run("3 renewals fired", () =>
                    advanceCycles(subscriptionId, 3),
                  )
                }
                disabled={isPending}
                title="Time-travel three billing cycles: PAYMENT.SALE.COMPLETED fires three times in order and the next billing date advances three plan intervals"
                className={BTN}
              >
                Renew ×3
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() =>
              run("Payment failure simulated", () =>
                failNextPayment(subscriptionId),
              )
            }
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
          onClick={() =>
            run("Subscription suspended", () =>
              suspendSubscriber(subscriptionId),
            )
          }
          disabled={isPending}
          title="Suspend billing — fires BILLING.SUBSCRIPTION.SUSPENDED. Reversible."
          className={BTN}
        >
          Suspend
        </button>
      )}
      {status === "ACTIVE" && planOptions.length > 0 && !approveLink && (
        <button
          type="button"
          onClick={() => {
            setSelectedPlan(planOptions[0].id);
            setChangingPlan(true);
          }}
          disabled={isPending}
          title="Upgrade or downgrade — POST /revise, then buyer approval, then BILLING.SUBSCRIPTION.UPDATED"
          className={BTN}
        >
          Change plan
        </button>
      )}
      {status === "SUSPENDED" && (
        <button
          type="button"
          onClick={() =>
            run("Subscription reactivated", () =>
              reactivateSubscriber(subscriptionId),
            )
          }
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
    </span>
  );
}
