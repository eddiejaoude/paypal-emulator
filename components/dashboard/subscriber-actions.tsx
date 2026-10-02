"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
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
  refundLastPayment,
  reverseLastPaymentByPayPal,
  type SubscriberActionResult,
} from "@/app/actions/subscription";
import {
  canSubscriptionAction,
  SUBSCRIPTION_STATUS_PRESENTATION,
} from "@/lib/subscription-status";
import type { SubscriptionStatus } from "@/types";
import { Button, ButtonLink } from "@/components/ui/button";
import { actionLink, actionMessage, useToast } from "@/components/ui/toast";
import { useOutsideClick } from "@/lib/use-outside-click";
import {
  settledFocusIsFree,
  useServerAction,
} from "@/components/ui/use-server-action";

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

type Confirmation = "cancel" | "plan";
type SuccessDestination = "approval" | "main" | "terminal";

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
      <Button
        ref={triggerRef}
        onClick={() => (open ? setOpen(false) : openAt(0))}
        onKeyDown={onTriggerKeyDown}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Time-travel this subscription: fabricate a renewal, a failed payment or the end of the trial. Offline only. None of it is something a real PayPal account does."
        variant="default"
        size="sm"
      >
        Simulate <span aria-hidden>▾</span>
      </Button>
      {open && (
        <span
          role="menu"
          aria-label="Simulate"
          onKeyDown={onMenuKeyDown}
          className="inline-flex flex-wrap items-center gap-1 rounded-md border border-zinc-700 bg-zinc-950/60 p-1"
        >
          {simulations.map((sim, i) => (
            <Button
              key={sim.label}
              ref={(el) => {
                itemRefs.current[i] = el;
              }}
              role="menuitem"
              tabIndex={i === activeIndex ? 0 : -1}
              onClick={() => {
                closeToTrigger();
                sim.onSelect();
              }}
              disabled={disabled}
              title={sim.title}
              variant="default"
              size="sm"
            >
              {sim.label}
            </Button>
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
  const toast = useToast();
  const { run: runAction, isPending } = useServerAction({
    fallbackError:
      "Studio could not run that subscription action. Reload the page to " +
      "see the subscription's status, then try again.",
  });
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [changingPlan, setChangingPlan] = useState(false);
  const [selectedPlan, setSelectedPlan] = useState("");
  const [successDestination, setSuccessDestination] =
    useState<SuccessDestination | null>(null);
  /** Set after a successful revise — the buyer-consent step. */
  const [approveLink, setApproveLink] = useState<string | null>(null);
  const cancelQuestionId = useId();
  const planQuestionId = useId();
  const planSelectId = useId();
  const keepRef = useRef<HTMLButtonElement>(null);
  const planSelectRef = useRef<HTMLSelectElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const changePlanRef = useRef<HTMLButtonElement>(null);
  const approveRef = useRef<HTMLAnchorElement>(null);
  const terminalRef = useRef<HTMLSpanElement>(null);
  const returnTo = useRef<Confirmation | null>(null);
  // A new planId from the server means the revise landed (the buyer approved
  // in the overlay and the page refreshed) — the consent link is consumed.
  // Client state survives router.refresh(), so reconcile it here.
  const [seenPlanId, setSeenPlanId] = useState(planId);
  if (planId !== seenPlanId) {
    setSeenPlanId(planId);
    setApproveLink(null);
  }
  const planOptions = plans.filter((p) => p.id !== planId);

  useEffect(() => {
    if (confirmingCancel) {
      keepRef.current?.focus();
      return;
    }
    if (changingPlan) {
      planSelectRef.current?.focus();
      return;
    }
    if (successDestination) {
      const target =
        successDestination === "approval"
          ? approveRef.current
          : successDestination === "terminal"
            ? terminalRef.current
            : document.getElementById("main");
      if (target) {
        // Cleared either way, so a later render cannot revive a
        // destination the developer has already left behind.
        if (settledFocusIsFree()) target.focus();
        setSuccessDestination(null);
      }
      return;
    }
    const trigger = returnTo.current;
    if (!trigger) return;
    returnTo.current = null;
    const triggers = { cancel: cancelRef, plan: changePlanRef };
    triggers[trigger].current?.focus();
  }, [approveLink, confirmingCancel, changingPlan, status, successDestination]);

  function dismissConfirmation(confirmation: Confirmation) {
    returnTo.current = confirmation;
    if (confirmation === "cancel") setConfirmingCancel(false);
    else setChangingPlan(false);
  }

  function onConfirmationKeyDown(
    event: ReactKeyboardEvent<HTMLSpanElement>,
    confirmation: Confirmation,
  ) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    dismissConfirmation(confirmation);
  }

  function requestPlanChange() {
    runAction(() => reviseSubscriber(subscriptionId, selectedPlan), {
      onSuccess: (result) => {
        const nextApproveLink = result.approveUrl ?? null;
        setApproveLink(nextApproveLink);
        setChangingPlan(false);
        setSuccessDestination(nextApproveLink ? "approval" : "main");
        // Deliberately no event name: nothing has changed yet. Revise only
        // produces BILLING.SUBSCRIPTION.UPDATED once the buyer approves.
        toast.success(
          "Plan change requested: the buyer must approve it before BILLING.SUBSCRIPTION.UPDATED fires",
        );
      },
      onError: (message) => toast.error(message),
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
    destination?: SuccessDestination,
  ) {
    runAction(action, {
      onSuccess: (result) => {
        if (destination) {
          setConfirmingCancel(false);
          setSuccessDestination(destination);
        }
        toast.success(actionMessage(headline, result), {
          link: actionLink(result),
        });
      },
      onError: (message) => toast.error(message),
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
      <span
        ref={terminalRef}
        tabIndex={-1}
        className="rounded text-[11px] text-zinc-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
        title={note}
      >
        {status.toLowerCase()}
      </span>
    );
  }

  if (confirmingCancel) {
    // The 5rem cap is the column contract, not a guess at the copy. The action
    // cell sits in an auto-layout table whose spare width is shared out in
    // proportion to what each column asks for, so anything that raises this
    // wrapper's intrinsic width drags every other column with it — w-min
    // (124px here) moves five of the seven headers and fails the width
    // assertion in e2e/subscription-lifecycle.spec.ts. The question wraps
    // inside 5rem; the button row keeps its own width below it.
    return (
      <span
        className="inline-flex w-20 flex-col items-start gap-1"
        onKeyDown={(event) => onConfirmationKeyDown(event, "cancel")}
      >
        <span id={cancelQuestionId} className="text-[11px] text-red-400">
          Cancel this subscription? It cannot be undone.
        </span>
        <span className="inline-flex gap-1.5 whitespace-nowrap">
          <Button
            key="cancel-keep"
            ref={keepRef}
            onClick={() => dismissConfirmation("cancel")}
            variant="default"
            size="sm"
            aria-describedby={cancelQuestionId}
          >
            Keep
          </Button>
          <Button
            key="cancel-confirm"
            onClick={() =>
              run(
                "Subscription cancelled",
                () => cancelSubscriber(subscriptionId),
                "terminal",
              )
            }
            disabled={isPending}
            variant="danger"
            size="sm"
            aria-describedby={cancelQuestionId}
          >
            Yes, cancel
          </Button>
        </span>
      </span>
    );
  }

  if (changingPlan) {
    return (
      <span
        className="inline-flex items-center gap-1.5 whitespace-nowrap"
        onKeyDown={(event) => onConfirmationKeyDown(event, "plan")}
      >
        <label
          id={planQuestionId}
          htmlFor={planSelectId}
          className="text-[11px] text-zinc-400"
        >
          Choose a new plan.
        </label>
        <select
          id={planSelectId}
          ref={planSelectRef}
          value={selectedPlan}
          onChange={(e) => setSelectedPlan(e.target.value)}
          className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-200 focus:outline-none focus:ring-1 focus:ring-blue-500"
        >
          {planOptions.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <Button
          key="plan-keep"
          ref={keepRef}
          onClick={() => dismissConfirmation("plan")}
          variant="default"
          size="sm"
          aria-describedby={planQuestionId}
        >
          Keep
        </Button>
        <Button
          key="plan-confirm"
          onClick={requestPlanChange}
          disabled={isPending || !selectedPlan}
          variant="default"
          size="sm"
          aria-describedby={planQuestionId}
        >
          Request change
        </Button>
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
  // Money going back OUT of a subscription: both arrive as v1 sale events
  // naming the sale they reversed, and neither has an API call that fires it
  // (PayPal's sale-refund endpoint is the deprecated v1 Payments API, and a
  // reversal is PayPal's own doing).
  simulations.push({
    label: "Refund last payment",
    title:
      "Refund the most recent renewal: fires PAYMENT.SALE.REFUNDED, whose resource names the sale in sale_id. The transaction list then shows that cycle REFUNDED.",
    onSelect: () =>
      run("Last payment refunded", () => refundLastPayment(subscriptionId)),
  });
  simulations.push({
    label: "Reverse last payment",
    title:
      "PayPal takes the most recent renewal back (a chargeback or a funding reversal): fires PAYMENT.SALE.REVERSED. No API call produces this one",
    onSelect: () =>
      run("Last payment reversed by PayPal", () =>
        reverseLastPaymentByPayPal(subscriptionId),
      ),
  });
  simulations.push({
    label: "Expire term",
    title:
      "Run the term out: the last billing cycle completes, so the subscription EXPIRES and BILLING.SUBSCRIPTION.EXPIRED fires. Terminal: an expired subscription cannot be reactivated.",
    onSelect: () =>
      run("Term expired", () => expireSubscription(subscriptionId)),
  });

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {approveLink && (
        <ButtonLink
          key="approve-change"
          ref={approveRef}
          href={approveLink}
          variant="primary"
          size="sm"
          title="The plan does not change until the buyer approves. Open the approval page."
        >
          Approve change →
        </ButtonLink>
      )}
      {status === "APPROVAL_PENDING" && offline && (
        <Button
          onClick={() =>
            run("Buyer approval simulated", () =>
              approveSubscriber(subscriptionId),
            )
          }
          disabled={isPending}
          title="Simulate the buyer approving: activates the subscription and fires BILLING.SUBSCRIPTION.ACTIVATED"
          variant="default"
          size="sm"
        >
          Approve
        </Button>
      )}
      {status === "APPROVED" && offline && (
        <Button
          onClick={() =>
            run("Billing started", () => startBillingNow(subscriptionId))
          }
          disabled={isPending}
          title="Reach the subscription's start_time: PayPal activates it on its own clock and fires BILLING.SUBSCRIPTION.ACTIVATED. There is no API call that starts it early."
          variant="default"
          size="sm"
        >
          Start billing
        </Button>
      )}
      {canSuspend && (
        <Button
          onClick={() =>
            run("Subscription suspended", () =>
              suspendSubscriber(subscriptionId),
            )
          }
          disabled={isPending}
          title="Suspend billing: fires BILLING.SUBSCRIPTION.SUSPENDED. Reversible."
          variant="default"
          size="sm"
        >
          Suspend
        </Button>
      )}
      {status === "ACTIVE" && planOptions.length > 0 && !approveLink && (
        <Button
          key="change-plan"
          ref={changePlanRef}
          onClick={() => {
            // Rendered only when there is a plan to switch to.
            const [firstPlan] = planOptions;
            if (!firstPlan) return;
            setSuccessDestination(null);
            setSelectedPlan(firstPlan.id);
            setChangingPlan(true);
          }}
          disabled={isPending}
          title="Upgrade or downgrade: POST /revise, then buyer approval, then BILLING.SUBSCRIPTION.UPDATED"
          variant="default"
          size="sm"
        >
          Change plan
        </Button>
      )}
      {canActivate && (
        <Button
          onClick={() =>
            run("Subscription reactivated", () =>
              reactivateSubscriber(subscriptionId),
            )
          }
          disabled={isPending}
          title="Reactivate billing: fires BILLING.SUBSCRIPTION.ACTIVATED"
          variant="default"
          size="sm"
        >
          Reactivate
        </Button>
      )}
      {status === "ACTIVE" && offline && (
        <SimulateMenu simulations={simulations} disabled={isPending} />
      )}
      {canCancel && (
        <Button
          key="cancel-subscription"
          ref={cancelRef}
          onClick={() => {
            setSuccessDestination(null);
            setConfirmingCancel(true);
          }}
          disabled={isPending}
          title="Cancel the subscription: terminal, cannot be undone"
          variant="danger"
          size="sm"
        >
          Cancel subscription
        </Button>
      )}
    </span>
  );
}
