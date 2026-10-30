"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  acceptClaim,
  acceptDisputeOffer,
  adjudicateDispute,
  escalateDispute,
  makeDisputeOffer,
  provideDisputeEvidence,
  sendDisputeMessage,
  type DisputeActionResult,
} from "@/app/actions/dispute";
import { Button } from "@/components/ui/button";
import { NoActions } from "@/components/ui/empty-state";
import { actionLink, actionMessage, useToast } from "@/components/ui/toast";
import {
  settledFocusIsFree,
  useServerAction,
} from "@/components/ui/use-server-action";

interface Props {
  disputeId: string;
  resolved: boolean;
  /** INQUIRY or CHARGEBACK — messages and offers are inquiry-only. */
  stage: "INQUIRY" | "CHARGEBACK";
  /** Evidence is only accepted while it is the merchant's turn. */
  awaitingSeller: boolean;
  /** An offer is outstanding, so the buyer's answer is the next move. */
  offerPending: boolean;
  /** The disputed amount, the ceiling on an offer. */
  amount: number;
}

/** The row's terminal answers, each asked as a question before it runs. */
type ConfirmForm = "accept" | "seller-win" | "buyer-win";
/** Which inline form the row is showing, if any. */
type OpenForm = "message" | "evidence" | "offer" | "escalate" | ConfirmForm;
type SuccessDestination =
  "message" | "evidence" | "buyer-offer" | "accept" | "terminal";

/**
 * The question, the confirm button and the call for each terminal answer.
 * One shape for all three, so a claim accepted and a dispute adjudicated
 * ask the same way: a question, Keep (focused), and the button that runs it
 * (#1193). Danger where money goes back to the buyer.
 */
const CONFIRMS: Record<
  ConfirmForm,
  {
    question: string;
    confirm: string;
    variant: "danger" | "primary";
    headline: string;
    settle: (disputeId: string) => Promise<DisputeActionResult>;
  }
> = {
  accept: {
    question: "Accept the claim? This refunds the buyer.",
    confirm: "Yes, accept",
    variant: "danger",
    headline: "Claim accepted, buyer refunded",
    settle: (disputeId) => acceptClaim(disputeId),
  },
  "seller-win": {
    question:
      "Settle in your favor? The dispute closes and the money stays captured.",
    confirm: "Yes, settle",
    variant: "primary",
    headline: "Settled in your favor",
    settle: (disputeId) => adjudicateDispute(disputeId, "SELLER_FAVOR"),
  },
  "buyer-win": {
    question: "Settle for the buyer? This refunds the capture.",
    confirm: "Yes, refund",
    variant: "danger",
    headline: "Settled for the buyer",
    settle: (disputeId) => adjudicateDispute(disputeId, "BUYER_FAVOR"),
  },
};

function isConfirm(form: OpenForm | null): form is ConfirmForm {
  return form === "accept" || form === "seller-win" || form === "buyer-win";
}

/**
 * Every response a merchant can make to a dispute, from the row.
 *
 * The buttons mirror the API exactly: the dispute's own links say which
 * actions it will accept (see buildDispute in lib/emulator/wire.ts), so the
 * row offers a control only where the endpoint would answer 200 — no
 * message on a claim, no evidence while the buyer owes the answer, no second
 * offer while the first is outstanding. Each action reports the webhook it
 * fired, because that delivery is what the developer's handler must survive.
 */
export function DisputeActions({
  disputeId,
  resolved,
  stage,
  awaitingSeller,
  offerPending,
  amount,
}: Props) {
  const toast = useToast();
  const { run: runAction, isPending } = useServerAction({
    fallbackError:
      "PayPal Emulator could not run that dispute action. Reload the page to see " +
      "whether the dispute moved, then try again.",
  });
  const [open, setOpen] = useState<OpenForm | null>(null);
  const [successDestination, setSuccessDestination] =
    useState<SuccessDestination | null>(null);
  const [text, setText] = useState("");
  const [offerAmount, setOfferAmount] = useState("");
  const [tracking, setTracking] = useState("");
  const questionId = useId();
  const keepRef = useRef<HTMLButtonElement>(null);
  const noteRef = useRef<HTMLInputElement>(null);
  const trackingRef = useRef<HTMLInputElement>(null);
  const offerAmountRef = useRef<HTMLInputElement>(null);
  const messageRef = useRef<HTMLButtonElement>(null);
  const evidenceRef = useRef<HTMLButtonElement>(null);
  const offerRef = useRef<HTMLButtonElement>(null);
  const buyerOfferRef = useRef<HTMLButtonElement>(null);
  const escalateRef = useRef<HTMLButtonElement>(null);
  const acceptRef = useRef<HTMLButtonElement>(null);
  const sellerWinRef = useRef<HTMLButtonElement>(null);
  const buyerWinRef = useRef<HTMLButtonElement>(null);
  const terminalRef = useRef<HTMLSpanElement>(null);
  const returnTo = useRef<OpenForm | null>(null);
  // Set by a failed action that reopens its form, read once by the effect
  // below. A ref, like returnTo: nothing renders from it.
  const reopenedBySettle = useRef(false);

  useEffect(() => {
    // A form the developer opened always takes focus: their own press is
    // what unmounted the trigger. A form a failed action reopened takes it
    // only if they have not moved on while it was pending.
    const settled = reopenedBySettle.current;
    reopenedBySettle.current = false;
    if (settled && !settledFocusIsFree()) return;
    if (isConfirm(open)) {
      keepRef.current?.focus();
      return;
    }
    if (open === "message" || open === "escalate") {
      noteRef.current?.focus();
      return;
    }
    if (open === "evidence") {
      trackingRef.current?.focus();
      return;
    }
    if (open === "offer") {
      offerAmountRef.current?.focus();
      return;
    }
    const trigger = returnTo.current;
    if (!trigger) return;
    returnTo.current = null;
    const triggers = {
      message: messageRef,
      evidence: evidenceRef,
      offer: offerRef,
      escalate: escalateRef,
      accept: acceptRef,
      "seller-win": sellerWinRef,
      "buyer-win": buyerWinRef,
    };
    triggers[trigger].current?.focus();
  }, [open]);

  useEffect(() => {
    if (!successDestination || isPending) return;
    const destinations = {
      message: messageRef,
      evidence: evidenceRef,
      "buyer-offer": buyerOfferRef,
      accept: acceptRef,
      terminal: terminalRef,
    };
    const target = destinations[successDestination].current;
    if (!target) return;
    // Cleared either way: a destination the developer has left behind must
    // not be revived by a later render that finds focus on the body.
    if (settledFocusIsFree()) target.focus();
    setSuccessDestination(null);
  }, [
    // The four props below are never read in this effect: each is the mount
    // condition of a focus target (awaitingSeller for Evidence, stage for
    // Message, offerPending for Buyer accepts offer, resolved for the
    // terminal span), so the refreshed render re-runs this effect and a
    // destination that was still null at settle finally gets focused.
    awaitingSeller,
    isPending,
    offerPending,
    resolved,
    stage,
    successDestination,
  ]);

  function openForm(form: OpenForm) {
    setSuccessDestination(null);
    setOpen(form);
  }

  function closeForm() {
    if (!open) return;
    setSuccessDestination(null);
    returnTo.current = open;
    setOpen(null);
  }

  function onFormKeyDown(event: ReactKeyboardEvent<HTMLSpanElement>) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    closeForm();
  }

  function run(
    headline: string,
    action: () => Promise<DisputeActionResult>,
    destination: SuccessDestination,
  ) {
    const wasOpen = open;
    setSuccessDestination(null);
    setOpen(null);
    runAction(action, {
      onSuccess: (result) => {
        setText("");
        setOfferAmount("");
        setTracking("");
        setSuccessDestination(destination);
        toast.success(actionMessage(headline, result), {
          link: actionLink(result),
        });
      },
      onError: (message) => {
        if (wasOpen) reopenedBySettle.current = true;
        setOpen(wasOpen);
        toast.error(message);
      },
    });
  }

  if (resolved) {
    return (
      <span
        ref={terminalRef}
        tabIndex={-1}
        className="rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
      >
        <NoActions />
      </span>
    );
  }

  if (isConfirm(open)) {
    const confirm = CONFIRMS[open];
    const confirmQuestionId = `${questionId}-${open}`;
    return (
      <span
        className="inline-flex items-center gap-1.5 whitespace-nowrap"
        onKeyDown={onFormKeyDown}
      >
        <span
          id={confirmQuestionId}
          role="alert"
          className={`text-[11px] ${confirm.variant === "danger" ? "text-red-400" : "text-zinc-300"}`}
        >
          {confirm.question}
        </span>
        <Button
          // Load-bearing: this key keeps React from relabeling Keep into an
          // unkeyed trigger and swallowing the focus event on dismissal.
          key={`${open}-keep`}
          ref={keepRef}
          onClick={closeForm}
          variant="default"
          size="sm"
          aria-describedby={confirmQuestionId}
        >
          Keep
        </Button>
        <Button
          key="form-submit"
          onClick={() =>
            run(confirm.headline, () => confirm.settle(disputeId), "terminal")
          }
          disabled={isPending}
          variant={confirm.variant}
          size="sm"
          aria-describedby={confirmQuestionId}
        >
          {confirm.confirm}
        </Button>
      </span>
    );
  }

  if (open === "message" || open === "escalate") {
    const escalating = open === "escalate";
    return (
      <span
        className="inline-flex flex-wrap items-center gap-1.5"
        onKeyDown={onFormKeyDown}
      >
        <label className="sr-only" htmlFor={`note-${disputeId}`}>
          {escalating ? "Escalation note" : "Message to the buyer"}
        </label>
        <input
          ref={noteRef}
          id={`note-${disputeId}`}
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={
            escalating ? "Why you are escalating" : "Message to the buyer"
          }
          className="w-56 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-100"
        />
        <Button
          // The keyed closer must unmount rather than become a closed-state
          // trigger at the same child index; the effect then moves focus.
          key="form-cancel"
          onClick={closeForm}
          variant="default"
          size="sm"
        >
          Cancel
        </Button>
        <Button
          // Submit closes this tree before the action settles. Its key keeps
          // the button from becoming a closed-state action during that render.
          key="form-submit"
          onClick={() =>
            escalating
              ? run(
                  "Escalated to a PayPal claim",
                  () => escalateDispute(disputeId, text),
                  "evidence",
                )
              : run(
                  "Message sent to the buyer",
                  () => sendDisputeMessage(disputeId, text),
                  "message",
                )
          }
          disabled={isPending || !text.trim()}
          variant="default"
          size="sm"
        >
          {escalating ? "Escalate" : "Send"}
        </Button>
      </span>
    );
  }

  if (open === "evidence") {
    return (
      <span
        className="inline-flex flex-wrap items-center gap-1.5"
        onKeyDown={onFormKeyDown}
      >
        <label className="sr-only" htmlFor={`tracking-${disputeId}`}>
          Tracking number
        </label>
        <input
          ref={trackingRef}
          id={`tracking-${disputeId}`}
          value={tracking}
          onChange={(event) => setTracking(event.target.value)}
          placeholder="Tracking number"
          className="w-40 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-100"
        />
        <label className="sr-only" htmlFor={`evidence-note-${disputeId}`}>
          Evidence notes
        </label>
        <input
          id={`evidence-note-${disputeId}`}
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="Notes"
          className="w-40 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-100"
        />
        <Button
          key="form-cancel"
          onClick={closeForm}
          variant="default"
          size="sm"
        >
          Cancel
        </Button>
        <Button
          key="form-submit"
          onClick={() =>
            run(
              "Proof of fulfillment filed",
              () =>
                provideDisputeEvidence(disputeId, {
                  evidenceType: "PROOF_OF_FULFILLMENT",
                  notes: text,
                  carrier: "OTHER",
                  trackingNumber: tracking,
                }),
              "accept",
            )
          }
          disabled={isPending || !tracking.trim()}
          variant="default"
          size="sm"
        >
          File evidence
        </Button>
      </span>
    );
  }

  if (open === "offer") {
    return (
      <span
        className="inline-flex flex-wrap items-center gap-1.5"
        onKeyDown={onFormKeyDown}
      >
        <label className="sr-only" htmlFor={`offer-${disputeId}`}>
          Offer amount
        </label>
        <input
          ref={offerAmountRef}
          id={`offer-${disputeId}`}
          value={offerAmount}
          onChange={(event) => setOfferAmount(event.target.value)}
          placeholder={`Up to ${amount.toFixed(2)}`}
          className="w-28 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-100"
        />
        <label className="sr-only" htmlFor={`offer-note-${disputeId}`}>
          Offer note
        </label>
        <input
          id={`offer-note-${disputeId}`}
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="Note to the buyer"
          className="w-40 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-100"
        />
        <Button
          key="form-cancel"
          onClick={closeForm}
          variant="default"
          size="sm"
        >
          Cancel
        </Button>
        <Button
          key="form-submit"
          onClick={() =>
            run(
              "Offer sent to the buyer",
              () =>
                makeDisputeOffer(disputeId, {
                  note: text || "Partial refund offered",
                  offerType: "REFUND",
                  amount: offerAmount,
                }),
              "buyer-offer",
            )
          }
          disabled={isPending || !offerAmount.trim()}
          variant="default"
          size="sm"
        >
          Send offer
        </Button>
      </span>
    );
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {awaitingSeller && (
        <Button
          key="action-evidence"
          ref={evidenceRef}
          onClick={() => openForm("evidence")}
          disabled={isPending}
          title="Provide evidence: a proof of fulfillment with the tracking number"
          variant="default"
          size="sm"
        >
          Evidence
        </Button>
      )}
      {stage === "INQUIRY" && (
        <Button
          key="action-message"
          ref={messageRef}
          onClick={() => openForm("message")}
          disabled={isPending}
          title="Send the buyer a message: inquiries only"
          variant="default"
          size="sm"
        >
          Message
        </Button>
      )}
      {stage === "INQUIRY" && !offerPending && (
        <Button
          key="action-offer"
          ref={offerRef}
          onClick={() => openForm("offer")}
          disabled={isPending}
          title="Offer the buyer a refund to settle the inquiry"
          variant="default"
          size="sm"
        >
          Offer
        </Button>
      )}
      {offerPending && (
        <Button
          key="action-buyer-offer"
          ref={buyerOfferRef}
          onClick={() =>
            run(
              "Offer accepted, buyer refunded",
              () => acceptDisputeOffer(disputeId),
              "terminal",
            )
          }
          disabled={isPending}
          title="Accept the offer as the buyer (simulated): PayPal refunds the offered amount"
          variant="default"
          size="sm"
        >
          Buyer accepts offer
        </Button>
      )}
      {stage === "INQUIRY" && (
        <Button
          key="action-escalate"
          ref={escalateRef}
          onClick={() => openForm("escalate")}
          disabled={isPending}
          title="Escalate the inquiry to a PayPal claim"
          variant="default"
          size="sm"
        >
          Escalate
        </Button>
      )}
      <Button
        key="action-accept"
        ref={acceptRef}
        onClick={() => openForm("accept")}
        disabled={isPending}
        title="Accept liability: this resolves the dispute in the buyer's favor and refunds the capture"
        variant="danger"
        size="sm"
      >
        Accept claim
      </Button>
      <Button
        key="action-seller-win"
        ref={sellerWinRef}
        onClick={() => openForm("seller-win")}
        disabled={isPending}
        title="Sandbox-only adjudication: settle in your favor with no refund"
        variant="default"
        size="sm"
      >
        Win as seller
      </Button>
      <Button
        key="action-buyer-win"
        ref={buyerWinRef}
        onClick={() => openForm("buyer-win")}
        disabled={isPending}
        title="Sandbox-only adjudication: settle in the buyer's favor and refund the capture"
        variant="danger"
        size="sm"
      >
        Buyer wins
      </Button>
    </span>
  );
}
