"use client";

import {
  useEffect,
  useRef,
  useState,
  useTransition,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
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
  startBillingNow,
  expireSubscription,
  type SubscriberActionResult,
} from "@/app/actions/subscription";
import {
  canSubscriptionAction,
  SUBSCRIPTION_STATUS_PRESENTATION,
} from "@/lib/subscription-status";
import type { SubscriptionStatus } from "@/types";
import { BTN, BTN_DANGER, BTN_PRIMARY } from "@/components/ui/button-styles";
import { actionLink, actionMessage, useToast } from "@/components/ui/toast";
import { useOutsideClick } from "@/lib/use-outside-click";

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

// ─── Simulate menu ────────────────────────────────────────────────────────────

/** One entry in the Simulate menu. */
interface Simulation {
  label: string;
  title: string;
  onSelect: () => void;
}

/**
 * The offline time-travel simulations, behind one menu button.
 *
 * They are not the subscription's real lifecycle — they fabricate the passage
 * of time — so listing them flat beside Suspend / Change plan / Cancel made
 * every row six equal-weight buttons with no hint which of them a real PayPal
 * account would ever do. Collapsed, the row shows the genuine lifecycle
 * controls plus one "Simulate ▾".
 *
 * The panel is laid out INLINE rather than as an absolutely positioned
 * popover: the subscribers table scrolls horizontally, which makes it a
 * scroll container on both axes, so an overlay would be clipped by it. The
 * keyboard contract is the menu-button one either way — arrows move between
 * items, Home/End jump, Escape closes and hands focus back to the trigger.
 */
function SimulateMenu({
  simulations,
  disabled,
}: {
  simulations: Simulation[];
  disabled: boolean;
}) {
  const wrapRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  useOutsideClick(wrapRef, () => setOpen(false));

  // Roving focus: an open menu owns the focus, so the arrow keys have
  // something to move and Escape has somewhere to come back from.
  useEffect(() => {
    if (open) itemRefs.current[activeIndex]?.focus();
  }, [open, activeIndex]);

  function closeToTrigger() {
    setOpen(false);
    triggerRef.current?.focus();
  }

  function openAt(index: number) {
    setActiveIndex(index);
    setOpen(true);
  }

  function onTriggerKeyDown(e: ReactKeyboardEvent<HTMLButtonElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      openAt(0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      openAt(simulations.length - 1);
    }
  }

  function onMenuKeyDown(e: ReactKeyboardEvent<HTMLSpanElement>) {
    const last = simulations.length - 1;
    switch (e.key) {
      case "Escape":
        e.preventDefault();
        closeToTrigger();
        break;
      case "ArrowDown":
      case "ArrowRight":
        e.preventDefault();
        setActiveIndex((i) => (i === last ? 0 : i + 1));
        break;
      case "ArrowUp":
      case "ArrowLeft":
        e.preventDefault();
        setActiveIndex((i) => (i === 0 ? last : i - 1));
        break;
      case "Home":
        e.preventDefault();
        setActiveIndex(0);
        break;
      case "End":
        e.preventDefault();
        setActiveIndex(last);
        break;
      case "Tab":
        // Tabbing out of a menu closes it, but the focus move is the
        // browser's — don't fight it by pulling focus back to the trigger.
        setOpen(false);
        break;
    }
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => (open ? setOpen(false) : openAt(0))}
        onKeyDown={onTriggerKeyDown}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Time-travel this subscription: fabricate a renewal, a failed payment or the end of the trial. Offline only — none of it is something a real PayPal account does."
        className={BTN}
      >
        Simulate <span aria-hidden>▾</span>
      </button>
      {open && (
        <span
          role="menu"
          aria-label="Simulate"
          onKeyDown={onMenuKeyDown}
          className="inline-flex flex-wrap items-center gap-1 rounded-md border border-zinc-700 bg-zinc-950/60 p-1"
        >
          {simulations.map((sim, i) => (
            <button
              key={sim.label}
              ref={(el) => {
                itemRefs.current[i] = el;
              }}
              type="button"
              role="menuitem"
              tabIndex={i === activeIndex ? 0 : -1}
              onClick={() => {
                closeToTrigger();
                sim.onSelect();
              }}
              disabled={disabled}
              title={sim.title}
              className={BTN}
            >
              {sim.label}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}

// ─── Subscriber actions ───────────────────────────────────────────────────────

/**
 * Per-subscriber lifecycle controls. Suspend/reactivate are reversible and
 * act immediately; "Cancel subscription" is terminal (on real PayPal there is
 * no undo) so it always takes a two-step confirm. Time-travel simulations
 * exist offline only, behind the Simulate menu.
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
   * happened; the action supplies the event name, the new billing date, and
   * — when the consequence is off this page — where to go and read it.
   */
  function run(
    headline: string,
    action: () => Promise<SubscriberActionResult>,
  ) {
    setConfirmingCancel(false);
    startTransition(async () => {
      const result = await action();
      if (result.success) {
        toast.success(actionMessage(headline, result), {
          link: actionLink(result),
        });
      } else {
        toast.error(result.error ?? "Action failed");
      }
      router.refresh();
    });
  }

  // Nothing left to do: CANCELLED and EXPIRED are terminal, and an UNKNOWN
  // status is one Studio cannot reason about — offering it Suspend or Cancel
  // would be offering a call PayPal is certain to refuse. The row says which
  // it is and why, instead of a button that 422s.
  const canSuspend = canSubscriptionAction(status, "suspend");
  const canCancel = canSubscriptionAction(status, "cancel");
  const canActivate = canSubscriptionAction(status, "activate");
  if (!canSuspend && !canCancel && !canActivate) {
    const { note } = SUBSCRIPTION_STATUS_PRESENTATION[status];
    return (
      <span className="text-[11px] text-zinc-400" title={note}>
        {status.toLowerCase()}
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

  // The offline simulations for an ACTIVE subscriber. A trial has exactly one
  // interesting jump (its end); a billing subscription has the renewals.
  const simulations: Simulation[] = inTrial
    ? [
        {
          label: "End trial",
          title:
            "Jump to the trial's end: the first real PAYMENT.SALE.COMPLETED fires at the plan's regular price",
          onSelect: () =>
            run("Trial ended, first real payment billed", () =>
              endTrialNow(subscriptionId),
            ),
        },
      ]
    : [
        {
          label: "Renew now",
          title:
            "Simulate the next billing cycle: fires PAYMENT.SALE.COMPLETED and advances the next billing date",
          onSelect: () =>
            run("Renewal fired", () => fireRenewal(subscriptionId)),
        },
        {
          label: "Renew ×3",
          title:
            "Time-travel three billing cycles: PAYMENT.SALE.COMPLETED fires three times in order and the next billing date advances three plan intervals",
          onSelect: () =>
            run("3 renewals fired", () => advanceCycles(subscriptionId, 3)),
        },
      ];
  simulations.push({
    label: "Fail payment",
    title:
      "Simulate PayPal exhausting payment retries: fires BILLING.SUBSCRIPTION.PAYMENT.FAILED, then BILLING.SUBSCRIPTION.SUSPENDED",
    onSelect: () =>
      run("Payment failure simulated", () => failNextPayment(subscriptionId)),
  });
  simulations.push({
    label: "Expire term",
    title:
      "Run the term out: the last billing cycle completes, so the subscription EXPIRES and BILLING.SUBSCRIPTION.EXPIRED fires. Terminal — an expired subscription cannot be reactivated.",
    onSelect: () =>
      run("Term expired", () => expireSubscription(subscriptionId)),
  });

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {approveLink && (
        <Link
          href={approveLink}
          className={BTN_PRIMARY}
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
      {status === "APPROVED" && offline && (
        <button
          type="button"
          onClick={() =>
            run("Billing started", () => startBillingNow(subscriptionId))
          }
          disabled={isPending}
          title="Reach the subscription's start_time: PayPal activates it on its own clock and fires BILLING.SUBSCRIPTION.ACTIVATED — there is no API call that starts it early"
          className={BTN}
        >
          Start billing
        </button>
      )}
      {canSuspend && (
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
      {canActivate && (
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
      {status === "ACTIVE" && offline && (
        <SimulateMenu simulations={simulations} disabled={isPending} />
      )}
      {canCancel && (
        <button
          type="button"
          onClick={() => setConfirmingCancel(true)}
          disabled={isPending}
          title="Cancel the subscription — terminal, cannot be undone"
          className={BTN_DANGER}
        >
          Cancel subscription
        </button>
      )}
    </span>
  );
}
