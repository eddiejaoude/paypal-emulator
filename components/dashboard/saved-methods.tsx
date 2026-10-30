"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  deletePaymentTokenAction,
  type VaultActionResult,
} from "@/app/actions/vault";
import { Button } from "@/components/ui/button";
import { actionMessage, useToast } from "@/components/ui/toast";
import {
  settledFocusIsFree,
  useServerAction,
} from "@/components/ui/use-server-action";

/**
 * The delete button on one saved payment method.
 *
 * Deliberately the only action offered: PayPal's vault has no "edit" — a
 * changed card is a new token — so a row can be forgotten and nothing else.
 *
 * Forgetting is permanent (the token can never be charged again), so it asks
 * first, in the row, the way Accept claim and Cancel subscription do: a
 * question, Keep (focused, and what Escape means), and a danger confirm
 * (#1193).
 */
export function DeleteSavedMethod({
  tokenId,
  label,
  headingId,
}: {
  tokenId: string;
  label: string;
  /**
   * The id of the section heading focus moves to once the row is forgotten:
   * the row, and every control in it, goes with the refresh.
   */
  headingId: string;
}) {
  const toast = useToast();
  const { run, isPending } = useServerAction({
    fallbackError:
      "PayPal Emulator could not forget that payment method. Reload the page to see " +
      "whether it went, then try again.",
  });
  const [confirming, setConfirming] = useState(false);
  const questionId = useId();
  const keepRef = useRef<HTMLButtonElement>(null);
  const forgetRef = useRef<HTMLButtonElement>(null);
  // Set when Keep or Escape closes the question, read once by the effect:
  // the press unmounted the control that had focus, so it goes back to
  // Forget rather than to <body>.
  const returnToTrigger = useRef(false);
  // Set by a failed delete that asks again; that reopening takes focus only
  // if the developer has not moved on while it was pending (#577).
  const reopenedBySettle = useRef(false);

  useEffect(() => {
    const settled = reopenedBySettle.current;
    reopenedBySettle.current = false;
    if (confirming) {
      if (settled && !settledFocusIsFree()) return;
      keepRef.current?.focus();
      return;
    }
    if (!returnToTrigger.current) return;
    returnToTrigger.current = false;
    forgetRef.current?.focus();
  }, [confirming]);

  function keep() {
    returnToTrigger.current = true;
    setConfirming(false);
  }

  function onQuestionKeyDown(event: ReactKeyboardEvent<HTMLSpanElement>) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    keep();
  }

  function forget() {
    setConfirming(false);
    run(() => deletePaymentTokenAction(tokenId), {
      onSuccess: (result: VaultActionResult) => {
        toast.success(actionMessage(`Forgot ${label}`, result));
        // Pressing Yes unmounted it, so focus is on <body> unless the
        // developer moved it while the delete ran.
        if (settledFocusIsFree()) document.getElementById(headingId)?.focus();
      },
      onError: (message) => {
        reopenedBySettle.current = true;
        setConfirming(true);
        toast.error(message);
      },
    });
  }

  if (confirming) {
    return (
      <span
        className="inline-flex flex-wrap items-center justify-end gap-1.5"
        onKeyDown={onQuestionKeyDown}
      >
        <span id={questionId} role="alert" className="text-[11px] text-red-400">
          Forget {label}? The token cannot be charged again.
        </span>
        <Button
          // Keyed so React does not relabel Keep into the Forget trigger and
          // swallow the focus move on dismissal.
          key="forget-keep"
          ref={keepRef}
          onClick={keep}
          variant="default"
          size="sm"
          aria-describedby={questionId}
        >
          Keep
        </Button>
        <Button
          key="forget-confirm"
          onClick={forget}
          disabled={isPending}
          variant="danger"
          size="sm"
          aria-describedby={questionId}
        >
          Yes, forget
        </Button>
      </span>
    );
  }

  return (
    <Button
      key="forget"
      ref={forgetRef}
      onClick={() => setConfirming(true)}
      disabled={isPending}
      title={`Delete payment token ${tokenId}: fires VAULT.PAYMENT-TOKEN.DELETED, the event that tells your handler to stop charging it`}
      variant="default"
      size="sm"
    >
      Forget
    </Button>
  );
}
