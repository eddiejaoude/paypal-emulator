"use client";

import {
  startTransition,
  useEffect,
  useId,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  approveSubscriber,
  reviseSubscriber,
  suspendSubscriber,
  cancelSubscriber,
  reactivateSubscriber,
  fireRenewal,
  advanceSubscriptionTo,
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
import type { BillingPlan, SubscriptionStatus } from "@/types";
import { cn } from "@/lib/cn";
import { fmtCurrency } from "@/lib/format";
import { Button, ButtonLink } from "@/components/ui/button";
import { actionLink, actionMessage, useToast } from "@/components/ui/toast";
import {
  SimulateMenu,
  type Simulation,
} from "@/components/dashboard/simulate-menu";
import {
  settledFocusIsFree,
  useServerAction,
} from "@/components/ui/use-server-action";

type PlanOption = Pick<BillingPlan, "id" | "name" | "price">;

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
  /**
   * The day (yyyy-mm-dd) the subscription next charges: its trial end while
   * in a trial, otherwise its next billing date. Nothing bills before it, so
   * the Advance to date… picker starts there. Absent when nothing is
   * scheduled.
   */
  nextChargeDate?: string | undefined;
}

/** The two ways to end a subscription for good, each asked first. */
type Terminal = "cancel" | "expire";
type Confirmation = Terminal | "plan" | "advance";
type SuccessDestination = "approval" | "main" | "terminal";

/**
 * The question and the confirm for each terminal action. One shape, so
 * Expire term asks the way Cancel subscription does: neither can be undone,
 * and the row has one way of saying so (#975).
 */
const TERMINAL_QUESTIONS: Record<
  Terminal,
  {
    question: string;
    confirm: string;
    headline: string;
    end: (subscriptionId: string) => Promise<SubscriberActionResult>;
  }
> = {
  cancel: {
    question: "Cancel this subscription? It cannot be undone.",
    confirm: "Yes, cancel",
    headline: "Subscription cancelled",
    end: (subscriptionId) => cancelSubscriber(subscriptionId),
  },
  expire: {
    question:
      "Expire the term? The subscription ends and cannot be reactivated.",
    confirm: "Yes, expire",
    headline: "Term expired",
    end: (subscriptionId) => expireSubscription(subscriptionId),
  },
};

/**
 * Per-subscriber lifecycle controls. Suspend/reactivate are reversible and
 * act immediately; "Cancel subscription" is terminal (on real PayPal there is
 * no undo) so it always takes a two-step confirm, and so does the Simulate
 * menu's "Expire term", for the same reason. Time-travel simulations exist
 * offline only, behind the Simulate menu.
 */
export function SubscriberActions({
  subscriptionId,
  status,
  planId,
  plans,
  inTrial = false,
  offline,
  nextChargeDate,
}: Props) {
  const toast = useToast();
  const { run: runAction, isPending } = useServerAction({
    fallbackError:
      "PayPal Emulator could not run that subscription action. Reload the page to " +
      "see the subscription's status, then try again.",
  });
  const [askingTerminal, setAskingTerminal] = useState<Terminal | null>(null);
  const [changingPlan, setChangingPlan] = useState(false);
  const [selectedPlan, setSelectedPlan] = useState("");
  const [advancing, setAdvancing] = useState(false);
  const [advanceDate, setAdvanceDate] = useState("");
  const [successDestination, setSuccessDestination] =
    useState<SuccessDestination | null>(null);
  /** Set after a successful revise — the buyer-consent step. */
  const [approveLink, setApproveLink] = useState<string | null>(null);
  const terminalQuestionId = useId();
  const planQuestionId = useId();
  const planSelectId = useId();
  const planChoiceId = useId();
  const advanceQuestionId = useId();
  const advanceInputId = useId();
  const keepRef = useRef<HTMLButtonElement>(null);
  const planSelectRef = useRef<HTMLSelectElement>(null);
  const advanceInputRef = useRef<HTMLInputElement>(null);
  const simulateRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const changePlanRef = useRef<HTMLButtonElement>(null);
  const approveRef = useRef<HTMLAnchorElement>(null);
  const terminalRef = useRef<HTMLSpanElement>(null);
  const controlsRef = useRef<HTMLSpanElement>(null);
  const returnTo = useRef<Confirmation | null>(null);
  // The row control that holds focus, kept after it unmounts so the commit
  // that removed it can tell (#1096). A ref: nothing renders from it.
  const focusedControl = useRef<HTMLElement | null>(null);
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
    if (askingTerminal) {
      keepRef.current?.focus();
      return;
    }
    if (changingPlan) {
      planSelectRef.current?.focus();
      return;
    }
    if (advancing) {
      advanceInputRef.current?.focus();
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
    const triggers = {
      cancel: cancelRef,
      // Expire term is a Simulate item: the menu's button is what is left.
      expire: simulateRef,
      plan: changePlanRef,
      advance: simulateRef,
    };
    triggers[trigger].current?.focus();
  }, [
    approveLink,
    askingTerminal,
    changingPlan,
    advancing,
    status,
    successDestination,
  ]);

  // A refresh the developer did not ask for can take the focused control
  // away: the header's live listener re-renders the page for every webhook,
  // so a subscription cancelled in another tab turns this row terminal and
  // unmounts its Simulate menu, Suspend and Cancel under a keyboard user,
  // and focus falls to the body (#1096). It goes to what the row still has
  // instead: the terminal status, whose text says what happened, or else
  // the first control the row still offers. Only when the control that went
  // held focus and focus has gone nowhere since, the #577 rule: focus
  // anywhere else was the developer's move. A Simulate item whose menu
  // stays is not this effect's: the menu closes to its own button when its
  // items change (simulate-menu.tsx), before this runs.
  //
  // It stands down while the row's own action holds a destination: the
  // effect above names where that one goes, and until the refresh mounts it
  // (the terminal span after a cancel) the row is still the old one, whose
  // first control is Suspend on a subscription just cancelled.
  //
  // No dependency list, because the refresh that removes a control can
  // change any prop or none of this component's state.
  useEffect(() => {
    if (successDestination) return;
    const lost = focusedControl.current;
    if (!lost || lost.isConnected) return;
    if (!settledFocusIsFree()) {
      focusedControl.current = null;
      return;
    }
    // The row's buttons stay mounted, hidden and inert, under an open cancel
    // question or plan picker (#1111, #1115), so `:enabled` alone would pick
    // an invisible one.
    const controls = controlsRef.current?.querySelectorAll<HTMLElement>(
      "a[href], button:enabled, select:enabled",
    );
    const target =
      terminalRef.current ??
      [...(controls ?? [])].find((control) => !control.closest("[inert]"));
    // Kept when nothing can take it yet: every control is disabled while an
    // action is pending, and the commit that ends it runs this again.
    if (!target) return;
    focusedControl.current = null;
    target.focus();
  });

  // On each branch that renders controls. A blur to another element outside
  // the row lets go at once. A blur that goes nowhere is ambiguous when it
  // fires: Chrome fires it during the removal of the focused control (and
  // when it is disabled), a window losing focus fires it, and so does a
  // click on empty page. One microtask later they differ: a removed control
  // is disconnected, a disabled one is `:disabled`, a window blur leaves it
  // as the active element. Only the click away leaves it connected, enabled
  // and not active, and that is the developer leaving, so the record goes:
  // a refresh minutes later must not pull them back into this row.
  const focusTracking = {
    ref: controlsRef,
    onFocus: (event: ReactFocusEvent<HTMLSpanElement>) => {
      if (event.target instanceof HTMLElement) {
        focusedControl.current = event.target;
      }
    },
    onBlur: (event: ReactFocusEvent<HTMLSpanElement>) => {
      if (event.relatedTarget) {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          focusedControl.current = null;
        }
        return;
      }
      const control = event.target;
      queueMicrotask(() => {
        if (
          focusedControl.current === control &&
          control.isConnected &&
          !control.matches(":disabled") &&
          document.activeElement !== control
        ) {
          focusedControl.current = null;
        }
      });
    },
  };

  function dismissConfirmation(confirmation: Confirmation) {
    returnTo.current = confirmation;
    if (confirmation === "cancel" || confirmation === "expire") {
      setAskingTerminal(null);
    } else if (confirmation === "plan") setChangingPlan(false);
    else setAdvancing(false);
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
   * Bill every cycle due by the chosen date. The picker closes on success
   * and focus goes back to the Simulate button it was opened from, where
   * every other simulation leaves it; a refusal keeps it open, so the next
   * date is one edit away. The close is a transition so it commits with
   * the end of pending (see useServerAction's RunHandlers): a commit ahead
   * of it would hand focus to a Simulate button still disabled.
   */
  function requestAdvance() {
    const target = advanceDate;
    runAction(() => advanceSubscriptionTo(subscriptionId, target), {
      onSuccess: (result) => {
        startTransition(() => dismissConfirmation("advance"));
        const cycles = result.cyclesBilled ?? 0;
        const headline = `${cycles} ${cycles === 1 ? "renewal" : "renewals"} billed through ${result.billedThrough ?? target}`;
        toast.success(actionMessage(headline, result), {
          link: actionLink(result),
        });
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
          setAskingTerminal(null);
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
  // status is one PayPal Emulator cannot reason about — offering it Suspend or Cancel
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

  // The offline simulations for an ACTIVE subscriber. A trial has one
  // interesting jump (its end), or a run of billing from it; a billing
  // subscription has the renewals.
  const advanceToDate: Simulation = {
    label: "Advance to date…",
    description: inTrial
      ? "Ends the trial on its date, then bills every cycle due by a date you choose: PAYMENT.SALE.COMPLETED for each."
      : "Bills every cycle due by a date you choose, each dated its cycle: PAYMENT.SALE.COMPLETED for each.",
    group: "Billing",
    onSelect: () => {
      setSuccessDestination(null);
      setAdvanceDate(nextChargeDate ?? "");
      setAdvancing(true);
    },
  };
  const simulations: Simulation[] = inTrial
    ? [
        {
          label: "End trial",
          description:
            "Bills the first regular payment: PAYMENT.SALE.COMPLETED.",
          group: "Billing",
          onSelect: () =>
            run("Trial ended, first real payment billed", () =>
              endTrialNow(subscriptionId),
            ),
        },
        advanceToDate,
      ]
    : [
        {
          label: "Renew now",
          description: "Bills the next cycle: PAYMENT.SALE.COMPLETED.",
          group: "Billing",
          onSelect: () =>
            run("Renewal fired", () => fireRenewal(subscriptionId)),
        },
        advanceToDate,
      ];
  simulations.push({
    label: "Fail payment",
    description:
      "Retries run out: BILLING.SUBSCRIPTION.PAYMENT.FAILED, then BILLING.SUBSCRIPTION.SUSPENDED.",
    group: "Failed payment",
    onSelect: () =>
      run("Payment failure simulated", () => failNextPayment(subscriptionId)),
  });
  // Money going back OUT of a subscription: both arrive as v1 sale events
  // naming the sale they reversed, and neither has an API call that fires it
  // (PayPal's sale-refund endpoint is the deprecated v1 Payments API, and a
  // reversal is PayPal's own doing).
  simulations.push({
    label: "Refund last payment",
    description: "Refunds the latest renewal: PAYMENT.SALE.REFUNDED.",
    group: "Money back",
    onSelect: () =>
      run("Last payment refunded", () => refundLastPayment(subscriptionId)),
  });
  simulations.push({
    label: "Reverse last payment",
    description: "PayPal takes the latest renewal back: PAYMENT.SALE.REVERSED.",
    group: "Money back",
    onSelect: () =>
      run("Last payment reversed by PayPal", () =>
        reverseLastPaymentByPayPal(subscriptionId),
      ),
  });
  simulations.push({
    label: "Expire term",
    description:
      "Ends the subscription for good: BILLING.SUBSCRIPTION.EXPIRED.",
    group: "End of term",
    destructive: true,
    onSelect: () => {
      setSuccessDestination(null);
      setAskingTerminal("expire");
    },
  });

  // A confirmation must not move the table (#966, #1111, #1115). The cell
  // sits in an auto-layout table, which sizes every column from the widest
  // minimum and preferred widths its cells ask for, so a confirmation whose
  // widths differ from the buttons it replaces re-flows the whole table: a
  // fixed 5rem box asked 0.19px more than the "Cancel subscription" button's
  // minimum, enough to round the Actions header from 129px to 130px, where
  // this row alone offered those buttons it shrank the column by 28px, and a
  // plan picker laid out on one line that could not wrap more than doubled
  // the column and pushed the table 200px past its container. So the buttons
  // stay mounted in place, hidden and inert, and keep asking for the same
  // widths, while the cancel question, the plan picker or the date picker
  // shares their grid cell and asks for none (contain-inline-size): it takes
  // the width the buttons already hold and wraps inside it, and the plan
  // select and the date input shrink to that width rather than past it
  // (max-w-full).
  const confirming = askingTerminal !== null || changingPlan || advancing;
  const terminal = askingTerminal ? TERMINAL_QUESTIONS[askingTerminal] : null;
  const chosenPlan = planOptions.find((p) => p.id === selectedPlan);
  return (
    <span {...focusTracking} className="inline-grid">
      <span
        inert={confirming}
        className={cn(
          "col-start-1 row-start-1 inline-flex flex-wrap items-center gap-1.5",
          confirming && "invisible",
        )}
      >
        {approveLink && (
          <ButtonLink
            key="approve-change"
            ref={approveRef}
            href={approveLink}
            variant="primary"
            size="sm"
            title="The plan does not change until the buyer approves. Open the approval page."
          >
            {/* One flex item, so the Button's gap does not widen the space
                before the arrow. The arrow is drawn, not read (#866). */}
            <span>
              Approve change <span aria-hidden="true">→</span>
            </span>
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
          <SimulateMenu
            simulations={simulations}
            disabled={isPending}
            triggerRef={simulateRef}
          />
        )}
        {canCancel && (
          <Button
            key="cancel-subscription"
            ref={cancelRef}
            onClick={() => {
              setSuccessDestination(null);
              setAskingTerminal("cancel");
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
      {changingPlan && (
        <span
          className="col-start-1 row-start-1 flex flex-col items-start gap-1 contain-inline-size"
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
            aria-describedby={chosenPlan ? planChoiceId : undefined}
            className="max-w-full rounded border border-zinc-700 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-200 focus:outline-none focus:ring-1 focus:ring-blue-500"
          >
            {planOptions.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {/* At the column's minimum the closed select shows about eight
              characters, and "Pro Monthly" and "Pro Monthly (14-day trial)"
              both read "Pro Month", so the choice is echoed in full where it
              can wrap (#1118). Inside contain-inline-size it asks for no
              width. Hidden as free-standing text, and read instead as the
              select's description, because the price is not in the option:
              a description may reference hidden content. */}
          {chosenPlan && (
            <span
              id={planChoiceId}
              aria-hidden="true"
              className="text-[11px] text-zinc-300"
            >
              {chosenPlan.name},{" "}
              {chosenPlan.price
                ? fmtCurrency(
                    chosenPlan.price.amount,
                    chosenPlan.price.currency,
                  )
                : "no fixed price"}
            </span>
          )}
          <span className="flex flex-wrap gap-1.5">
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
        </span>
      )}
      {advancing && (
        <span
          className="col-start-1 row-start-1 flex flex-col items-start gap-1 contain-inline-size"
          onKeyDown={(event) => onConfirmationKeyDown(event, "advance")}
        >
          <label
            id={advanceQuestionId}
            htmlFor={advanceInputId}
            className="text-[11px] text-zinc-400"
          >
            Advance billing to
          </label>
          <input
            id={advanceInputId}
            ref={advanceInputRef}
            type="date"
            value={advanceDate}
            min={nextChargeDate}
            onChange={(e) => setAdvanceDate(e.target.value)}
            className="max-w-full rounded border border-zinc-700 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-200 [color-scheme:dark] focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
          <span className="flex flex-wrap gap-1.5">
            <Button
              key="advance-keep"
              onClick={() => dismissConfirmation("advance")}
              variant="default"
              size="sm"
              aria-describedby={advanceQuestionId}
            >
              Keep
            </Button>
            <Button
              key="advance-confirm"
              onClick={requestAdvance}
              disabled={isPending || !advanceDate}
              variant="default"
              size="sm"
              aria-describedby={advanceQuestionId}
            >
              Advance
            </Button>
          </span>
        </span>
      )}
      {askingTerminal && terminal && (
        <span
          className="col-start-1 row-start-1 flex flex-col items-start gap-1 contain-inline-size"
          onKeyDown={(event) => onConfirmationKeyDown(event, askingTerminal)}
        >
          <span id={terminalQuestionId} className="text-[11px] text-red-400">
            {terminal.question}
          </span>
          <span className="flex flex-wrap gap-1.5">
            <Button
              key={`${askingTerminal}-keep`}
              ref={keepRef}
              onClick={() => dismissConfirmation(askingTerminal)}
              variant="default"
              size="sm"
              aria-describedby={terminalQuestionId}
            >
              Keep
            </Button>
            <Button
              key={`${askingTerminal}-confirm`}
              onClick={() =>
                run(
                  terminal.headline,
                  () => terminal.end(subscriptionId),
                  "terminal",
                )
              }
              disabled={isPending}
              variant="danger"
              size="sm"
              aria-describedby={terminalQuestionId}
            >
              {terminal.confirm}
            </Button>
          </span>
        </span>
      )}
    </span>
  );
}
