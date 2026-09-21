"use client";

import { useEffect, useId, useRef, useState } from "react";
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
import { useServerAction } from "@/components/ui/use-server-action";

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

/** Which inline form the row is showing, if any. */
type OpenForm = "message" | "evidence" | "offer" | "escalate" | "accept";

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
      "Studio could not run that dispute action. Reload the page to see " +
      "whether the dispute moved, then try again.",
  });
  const [open, setOpen] = useState<OpenForm | null>(null);
  const [text, setText] = useState("");
  const [offerAmount, setOfferAmount] = useState("");
  const [tracking, setTracking] = useState("");
  const acceptQuestionId = useId();
  const keepRef = useRef<HTMLButtonElement>(null);
  const noteRef = useRef<HTMLInputElement>(null);
  const trackingRef = useRef<HTMLInputElement>(null);
  const offerAmountRef = useRef<HTMLInputElement>(null);
  const messageRef = useRef<HTMLButtonElement>(null);
  const evidenceRef = useRef<HTMLButtonElement>(null);
  const offerRef = useRef<HTMLButtonElement>(null);
  const escalateRef = useRef<HTMLButtonElement>(null);
  const acceptRef = useRef<HTMLButtonElement>(null);
  const returnTo = useRef<OpenForm | null>(null);

  useEffect(() => {
    if (open === "accept") {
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
    };
    triggers[trigger].current?.focus();
  }, [open]);

  function closeForm() {
    if (!open) return;
    returnTo.current = open;
    setOpen(null);
  }

  function run(headline: string, action: () => Promise<DisputeActionResult>) {
    setOpen(null);
    runAction(action, {
      onSuccess: (result) => {
        setText("");
        setOfferAmount("");
        setTracking("");
        toast.success(actionMessage(headline, result), {
          link: actionLink(result),
        });
      },
      onError: (message) => toast.error(message),
    });
  }

  if (resolved) {
    return <NoActions />;
  }

  if (open === "accept") {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <span
          id={acceptQuestionId}
          role="alert"
          className="text-[11px] text-red-400"
        >
          Accept the claim? This refunds the buyer.
        </span>
        <Button
          // Load-bearing: this key keeps React from relabeling Keep into an
          // unkeyed trigger and swallowing the focus event on dismissal.
          key="accept-keep"
          ref={keepRef}
          onClick={closeForm}
          variant="default"
          size="sm"
          aria-describedby={acceptQuestionId}
        >
          Keep
        </Button>
        <Button
          key="form-submit"
          onClick={() =>
            run("Claim accepted, buyer refunded", () => acceptClaim(disputeId))
          }
          disabled={isPending}
          variant="danger"
          size="sm"
          aria-describedby={acceptQuestionId}
        >
          Yes, accept
        </Button>
      </span>
    );
  }

  if (open === "message" || open === "escalate") {
    const escalating = open === "escalate";
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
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
              ? run("Escalated to a PayPal claim", () =>
                  escalateDispute(disputeId, text),
                )
              : run("Message sent to the buyer", () =>
                  sendDisputeMessage(disputeId, text),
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
      <span className="inline-flex flex-wrap items-center gap-1.5">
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
            run("Proof of fulfilment filed", () =>
              provideDisputeEvidence(disputeId, {
                evidenceType: "PROOF_OF_FULFILLMENT",
                notes: text,
                carrier: "OTHER",
                trackingNumber: tracking,
              }),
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
      <span className="inline-flex flex-wrap items-center gap-1.5">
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
            run("Offer sent to the buyer", () =>
              makeDisputeOffer(disputeId, {
                note: text || "Partial refund offered",
                offerType: "REFUND",
                amount: offerAmount,
              }),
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
          ref={evidenceRef}
          onClick={() => setOpen("evidence")}
          disabled={isPending}
          title="Provide evidence — a proof of fulfilment with the tracking number"
          variant="default"
          size="sm"
        >
          Evidence
        </Button>
      )}
      {stage === "INQUIRY" && (
        <Button
          ref={messageRef}
          onClick={() => setOpen("message")}
          disabled={isPending}
          title="Send the buyer a message — inquiries only"
          variant="default"
          size="sm"
        >
          Message
        </Button>
      )}
      {stage === "INQUIRY" && !offerPending && (
        <Button
          ref={offerRef}
          onClick={() => setOpen("offer")}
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
          onClick={() =>
            run("Offer accepted, buyer refunded", () =>
              acceptDisputeOffer(disputeId),
            )
          }
          disabled={isPending}
          title="Accept the offer as the buyer (simulated) — PayPal refunds the offered amount"
          variant="default"
          size="sm"
        >
          Buyer accepts offer
        </Button>
      )}
      {stage === "INQUIRY" && (
        <Button
          ref={escalateRef}
          onClick={() => setOpen("escalate")}
          disabled={isPending}
          title="Escalate the inquiry to a PayPal claim"
          variant="default"
          size="sm"
        >
          Escalate
        </Button>
      )}
      <Button
        ref={acceptRef}
        onClick={() => setOpen("accept")}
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
