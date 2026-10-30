"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePathname, useRouter } from "next/navigation";
import {
  captureOrderAction,
  refundOrderAction,
  settleCaptureAction,
  authorizeOrderAction,
  captureAuthorizationAction,
  voidAuthorizationAction,
  type OrderActionResult,
} from "@/app/actions/order";
import { removeObservedPayment } from "@/app/actions/reset";
import { Button } from "@/components/ui/button";
import { NoActions } from "@/components/ui/empty-state";
import { RowActionCell } from "@/components/ui/row-action-cell";
import { actionLink, actionMessage, useToast } from "@/components/ui/toast";
import {
  settledFocusIsFree,
  useServerAction,
} from "@/components/ui/use-server-action";
import { roundMinorUnits } from "@/lib/money";
import { OBSERVED_PAYMENT_SOURCES } from "@/types";
import type { Order, PaymentSource, PaymentStatus } from "@/types";

interface Props {
  paymentId: string;
  status: PaymentStatus;
  /**
   * The order's genuine intent. Only Orders v2 orders are ever given actions
   * — the Payments table renders nothing here for a Transaction Search
   * reporting row, and the server actions refuse one anyway — so this is
   * required, never invented.
   */
  intent: Order["intent"];
  /** Capture amount — the ceiling for refunds. */
  amount: number;
  /** Already refunded (partial refunds) — remaining = amount − this. */
  refundedAmount?: number;
  /**
   * Whether PayPal Emulator's API target is its local emulator. Every action below
   * only exists there, so this decides whether the row has any at all.
   */
  offline: boolean;
  /**
   * How PayPal Emulator came to have this row. An observation (`proxy` or
   * `orders_api`) is the one kind PayPal Emulator may forget, because it is the one
   * kind PayPal might never report: the sync owns a `reporting` row and the
   * reseed owns an `emulator` one.
   */
  source: PaymentSource;
}

type Confirming = "refund" | "void" | "remove" | null;

/**
 * Why an order row on the sandbox target has no money buttons, said before
 * the click instead of after it: `requireOrder` in app/actions/order.ts
 * refuses all six actions outside offline mode, for exactly this reason.
 */
const EMULATOR_ONLY =
  "This order is real in PayPal's sandbox. Only PayPal Emulator's lifecycle actions " +
  "are emulator only because their capture and authorization ids do not " +
  "identify resources at PayPal.";

/**
 * What Remove does, inside the control that does it. A developer reading
 * "Remove" on a payment has to be told whether it reaches PayPal before
 * pressing it, not after.
 */
const REMOVAL_WHY =
  "Removes the row from PayPal Emulator only. The order still exists at PayPal and " +
  "nothing is sent there. Use it when PayPal will never report the " +
  "payment: an abandoned checkout, or an order belonging to a different " +
  "sandbox profile.";

/**
 * Why this row has no money buttons, said before the click instead of after
 * it. Two branches show it: an order on the sandbox target, and an
 * observation, which shows it beside a Remove.
 */
function NoActionsNote({
  status,
  intent,
}: {
  status: PaymentStatus;
  intent: Order["intent"];
}) {
  const triggerRef = useRef<HTMLSpanElement>(null);
  const tooltipRef = useRef<HTMLSpanElement>(null);
  const closeTimer = useRef<number | null>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [tooltipPosition, setTooltipPosition] = useState<{
    left: number;
    top?: number;
    bottom?: number;
  } | null>(null);
  const tooltipVisible = hovered || focused;

  const cancelClose = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimer.current = window.setTimeout(() => setHovered(false), 100);
  }, [cancelClose]);

  const placeTooltip = useCallback(() => {
    const trigger = triggerRef.current;
    const tooltip = tooltipRef.current;
    if (!trigger || !tooltip) return;

    const rect = trigger.getBoundingClientRect();
    const gap = 8;
    const gutter = 12;
    const width = Math.min(288, window.innerWidth - gutter * 2);
    const left = Math.min(
      Math.max(rect.left + rect.width / 2, gutter + width / 2),
      window.innerWidth - gutter - width / 2,
    );
    const tooltipHeight = tooltip.offsetHeight;

    setTooltipPosition(
      rect.top >= tooltipHeight + gap + gutter
        ? { left, bottom: window.innerHeight - rect.top + gap }
        : { left, top: rect.bottom + gap },
    );
  }, []);

  const attachTooltip = useCallback(
    (node: HTMLSpanElement | null) => {
      tooltipRef.current = node;
      if (node) placeTooltip();
    },
    [placeTooltip],
  );

  useEffect(() => cancelClose, [cancelClose]);

  useEffect(() => {
    if (!tooltipVisible) return;
    // The portal ref places it when it mounts; these listeners keep it with
    // the trigger while either viewport or table scroller moves.
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      cancelClose();
      setHovered(false);
      setFocused(false);
    }
    window.addEventListener("resize", placeTooltip);
    window.addEventListener("scroll", placeTooltip, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", placeTooltip);
      window.removeEventListener("scroll", placeTooltip, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [cancelClose, placeTooltip, tooltipVisible]);
  // A sandbox order waits for its buyer at PayPal, where PayPal Emulator's own
  // approval page cannot stand in for the wallet.
  if (status === "PENDING") {
    return <span className="text-[11px] text-zinc-400">awaiting buyer</span>;
  }
  // Where this row's next step actually lives, which is not one place for
  // every row. An order the proxy observed while it was still approved or
  // authorized moves on when the developer's own server calls PayPal again,
  // with the same Orders v2 call that put the row here, so sending that row
  // to the PayPal account sends it away from the code that owns it. A
  // captured or settling one is money PayPal already holds, and what is left
  // to do with it happens in the account.
  const nextStep =
    status === "APPROVED" && intent === "AUTHORIZE"
      ? "Authorize it from your server, or manage it in your PayPal account."
      : status === "APPROVED" || status === "AUTHORIZED"
        ? "Capture it from your server, or manage it in your PayPal account."
        : "Manage this payment in your PayPal account.";
  const why = `${EMULATOR_ONLY} ${nextStep}`;
  return (
    <span
      data-testid="emulator-only-note"
      className="inline-block text-[11px] text-zinc-400"
    >
      <span
        ref={triggerRef}
        tabIndex={0}
        onMouseEnter={() => {
          cancelClose();
          placeTooltip();
          setHovered(true);
        }}
        onMouseLeave={scheduleClose}
        onFocus={() => {
          placeTooltip();
          setFocused(true);
        }}
        onBlur={() => setFocused(false)}
        className="inline-block rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
      >
        emulator only
        <span className="sr-only">. {why}</span>
      </span>
      {tooltipVisible &&
        createPortal(
          <span
            ref={attachTooltip}
            data-testid="emulator-only-tooltip"
            aria-hidden="true"
            onMouseEnter={() => {
              cancelClose();
              setHovered(true);
            }}
            onMouseLeave={scheduleClose}
            style={{
              left: tooltipPosition?.left ?? -9999,
              top: tooltipPosition?.top,
              bottom: tooltipPosition?.bottom,
            }}
            className={`fixed z-50 w-72 max-w-[calc(100vw-1.5rem)] -translate-x-1/2 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-left text-xs font-normal leading-snug text-zinc-300 shadow-lg ${
              tooltipPosition
                ? "visible pointer-events-auto opacity-100"
                : "invisible pointer-events-none opacity-0"
            }`}
          >
            {why}
          </span>,
          document.body,
        )}
    </span>
  );
}

/**
 * Per-payment money actions. Capture/authorize act immediately; refund and
 * void are terminal (no undo on real PayPal) so they take a two-step
 * confirm. Every branch with a button is a RowActionCell, because the row
 * itself toggles the timeline on click.
 *
 * Offline only, and the row says so on the sandbox target rather than
 * offering a button the Server Action can only refuse. An order row is not
 * an offline-only thing any more: the recording proxy stores the order it
 * forwarded and a buyer-approval return stores the one it fetched, so
 * `kind: "order"` rows sit in a sandbox app's database too (#326, #335).
 */
export function PaymentActions({
  paymentId,
  status,
  intent,
  amount,
  refundedAmount = 0,
  offline,
  source,
}: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const toast = useToast();
  const { run: runAction, isPending } = useServerAction({
    fallbackError:
      "PayPal Emulator could not update that payment. Reload the page to see the " +
      "payment's status, then try again.",
  });
  const [confirming, setConfirming] = useState<Confirming>(null);
  const remaining = roundMinorUnits(amount - refundedAmount);
  const [refundValue, setRefundValue] = useState("");
  // One id per rendered control: several observed rows are on the page at
  // once, and two elements sharing an id would make every Remove describe
  // the first row's sentence.
  const removalWhyId = useId();
  const removalQuestionId = useId();
  const voidQuestionId = useId();
  const refundQuestionId = useId();
  const refundAmountId = useId();
  // The safe answer of whichever question is open. One ref for all three:
  // an observation returns early with only Remove, void needs AUTHORIZED
  // and refund needs a capture, so a row never renders two Keeps at once.
  const keepRef = useRef<HTMLButtonElement>(null);
  // The refund question's own target, because Keep is the wrong one there:
  // the input is pre-filled with the remaining balance, and reading or
  // changing that number is what the developer opened the question for.
  const refundAmountRef = useRef<HTMLInputElement>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  const voidRef = useRef<HTMLButtonElement>(null);
  const refundRef = useRef<HTMLButtonElement>(null);
  const actionGroupRef = useRef<HTMLSpanElement>(null);
  // Which control the question was asked from, set by Keep and read once by
  // the effect below. A ref, not state: nothing renders from it, and it must
  // not cause the render it is answering.
  const returnTo = useRef<Confirming>(null);

  // Focus follows the question, both ways. The press that asks it unmounts
  // the button it came from, so without this focus falls to <body>: the
  // question is on screen with nobody told about it, and the answer takes
  // several tabs to reach. Keep is the safe half, which is where PayPal Emulator's
  // two other confirmations put it (settings-reset.tsx,
  // settings-credentials.tsx). Keep then unmounts itself, so the way back
  // is the control the developer started from.
  useEffect(() => {
    if (confirming === "refund") {
      const input = refundAmountRef.current;
      input?.focus();
      // Selected, not just focused: the field already holds the whole
      // remaining balance, so the edit this question exists for replaces
      // that number. Typing 5 at the end of an unselected "42.00" asks to
      // refund 42.005, which the button then rejects for being over the
      // remainder.
      input?.select();
      return;
    }
    if (confirming) {
      keepRef.current?.focus();
      return;
    }
    const trigger = returnTo.current;
    if (!trigger) return;
    returnTo.current = null;
    const triggers = { remove: removeRef, void: voidRef, refund: refundRef };
    triggers[trigger].current?.focus();
  }, [confirming]);

  /**
   * Every money action reports, both ways: the row's new status alone never
   * says which webhook the developer's handler is about to receive, and a
   * failure that only changes nothing is indistinguishable from a no-op.
   * `headline` says what happened; the action supplies the event name and
   * the row it touched.
   */
  function run(headline: string, action: () => Promise<OrderActionResult>) {
    if (confirming === "refund" || confirming === "void") {
      actionGroupRef.current?.focus();
    }
    setConfirming(null);
    runAction(action, {
      onSuccess: (result) => {
        const link = actionLink(result);
        toast.success(actionMessage(headline, result), {
          // These same buttons sit ON the payment's own page; a link back to
          // the page you are already looking at is noise.
          link: link && link.href !== pathname ? link : undefined,
        });
      },
      onError: (message) => toast.error(message),
    });
  }

  /**
   * Forget an observation. Separate from `run` above because it is not a
   * money action: it reports no webhook, and it removes the row the press
   * came from, so the two things `run` does after a success (name the event,
   * link to the row) are both wrong here.
   */
  function removeRow() {
    setConfirming(null);
    runAction(() => removeObservedPayment(paymentId), {
      onSuccess: () => {
        toast.success("Observation removed");
        // On the payment's own page the removed row IS the page. Its next
        // render finds nothing and redirects to the list with a notice
        // blaming a sync or a mode switch (app/dashboard/payments/[id]),
        // which is not what happened, so go to the list ourselves.
        if (pathname.startsWith("/dashboard/payments/")) {
          router.replace("/dashboard/payments");
          return;
        }
        // In the table the row unmounts under the button that was focused,
        // and focus would fall to <body>. The main landmark is the skip
        // link's own target and the page's scroll container
        // (app/dashboard/layout.tsx), so it is a real place to stand and
        // does not race the revalidated render the way a sibling row does.
        // Unless the developer moved on while the removal was pending.
        if (settledFocusIsFree()) document.getElementById("main")?.focus();
      },
      onError: (message) => toast.error(message),
    });
  }

  const terminal =
    status === "REFUNDED" || status === "DECLINED" || status === "VOIDED";
  const refundable = status === "COMPLETED" || status === "PARTIALLY_REFUNDED";

  // An observation: PayPal Emulator saw this payment before PayPal reported it, and
  // PayPal may never report it (an abandoned checkout, or an order belonging
  // to a sandbox profile other than the selected one). That is the one row
  // PayPal Emulator owns outright, so it is the one row with a Remove: a sync owns a
  // `reporting` row and the reseed owns an `emulator` one, and
  // removeObservedPayment refuses both whatever this component renders.
  //
  // No money buttons here either, for the same reason the branch below has
  // none: every Orders v2 action is refused off the emulator (#335).
  if (OBSERVED_PAYMENT_SOURCES.includes(source)) {
    return (
      <RowActionCell>
        {/* A terminal row has no next step to name in either mode, which is
            why it shows no note anywhere else either. Remove still applies:
            a refunded observation is as unreportable as any other. */}
        {!terminal && <NoActionsNote status={status} intent={intent} />}
        {confirming === "remove" ? (
          <>
            <span id={removalQuestionId} className="text-[11px] text-red-400">
              Remove the row? PayPal has not reported this payment.
            </span>
            <Button
              ref={keepRef}
              onClick={() => {
                returnTo.current = "remove";
                setConfirming(null);
              }}
              variant="default"
              size="sm"
              aria-describedby={removalQuestionId}
            >
              Keep
            </Button>
            <Button
              onClick={removeRow}
              disabled={isPending}
              variant="danger"
              size="sm"
              aria-describedby={removalQuestionId}
            >
              Yes, remove
            </Button>
          </>
        ) : (
          <>
            <Button
              ref={removeRef}
              onClick={() => setConfirming("remove")}
              disabled={isPending}
              variant="danger"
              size="sm"
              aria-describedby={removalWhyId}
            >
              Remove
            </Button>
            {/* Described, not named: the sentence has to reach a keyboard
                user, and putting it inside the button made the accessible
                name forty-odd words that a screen reader reads out on every
                focus. A description is announced after the name and can be
                skipped. */}
            <span id={removalWhyId} hidden>
              {REMOVAL_WHY}
            </span>
          </>
        )}
      </RowActionCell>
    );
  }

  // PayPal's sandbox is the target: nothing below can run, so the row says
  // what it is instead of offering a refusal. A terminal row falls through
  // deliberately, to the same "no actions" cell it shows offline: it has no
  // actions in either mode, and naming the emulator would imply switching
  // target gives it some.
  if (!offline && !terminal) {
    return <NoActionsNote status={status} intent={intent} />;
  }

  return (
    <RowActionCell
      ref={actionGroupRef}
      role="group"
      aria-label={`Payment actions for ${paymentId}`}
      tabIndex={-1}
      className="rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
    >
      {status === "PENDING" && (
        // The required next step, not a detour: a PENDING order does nothing
        // until the buyer consents, so this carries the primary button
        // weight rather than reading as body-copy. router.push keeps the
        // soft navigation the dashboard's (...)approve interception needs to
        // open it as an overlay.
        <Button
          onClick={() =>
            router.push(`/approve?token=${encodeURIComponent(paymentId)}`)
          }
          title="Open the buyer approval page for this order"
          variant="primary"
          size="sm"
        >
          {/* One flex item, so the Button's gap does not widen the space
              before the arrow. The arrow is drawn, not read (#866). */}
          <span>
            Approve <span aria-hidden="true">→</span>
          </span>
        </Button>
      )}

      {status === "APPROVED" &&
        (intent === "AUTHORIZE" ? (
          <Button
            onClick={() =>
              run("Funds reserved", () => authorizeOrderAction(paymentId))
            }
            disabled={isPending}
            title="Reserve the funds: fires PAYMENT.AUTHORIZATION.CREATED"
            variant="default"
            size="sm"
          >
            Authorize
          </Button>
        ) : (
          <Button
            onClick={() =>
              run("Payment captured", () => captureOrderAction(paymentId))
            }
            disabled={isPending}
            title="Capture the payment: fires PAYMENT.CAPTURE.COMPLETED"
            variant="default"
            size="sm"
          >
            Capture
          </Button>
        ))}

      {status === "AUTHORIZED" &&
        (confirming === "void" ? (
          <>
            <span id={voidQuestionId} className="text-[11px] text-red-400">
              Void this authorization? It releases the reserved funds.
            </span>
            <Button
              // Load-bearing, not decoration. Without distinct keys React
              // reconciles this Button into the Void button that opened the
              // question, because both states of this slot are fragments
              // whose second child is a Button: the node stays, keeps the
              // focus it already had, and the effect's focus() fires no
              // focus event, so a screen reader hears nothing about the
              // question or its new description. Keyed, the trigger unmounts
              // and Keep mounts. The other two questions get that remount
              // without keys for reasons of their own: refund's slot holds a
              // fragment while the question is open and a bare Button while
              // it is not, and Remove's two fragments differ at their first
              // child, a span against a Button. Either way the element type
              // at the compared position changes, which is what this pair
              // lacked.
              key="keep"
              ref={keepRef}
              onClick={() => {
                returnTo.current = "void";
                setConfirming(null);
              }}
              variant="default"
              size="sm"
              aria-describedby={voidQuestionId}
            >
              Keep
            </Button>
            <Button
              onClick={() =>
                run("Authorization voided", () =>
                  voidAuthorizationAction(paymentId),
                )
              }
              disabled={isPending}
              variant="danger"
              size="sm"
              aria-describedby={voidQuestionId}
            >
              Yes, void
            </Button>
          </>
        ) : (
          <>
            <Button
              onClick={() =>
                run("Authorization captured", () =>
                  captureAuthorizationAction(paymentId),
                )
              }
              disabled={isPending}
              title="Move the reserved funds: fires PAYMENT.CAPTURE.COMPLETED"
              variant="default"
              size="sm"
            >
              Capture
            </Button>
            <Button
              // The other half of the pair keyed above: this key is what
              // makes Keep a different child rather than this node relabelled.
              key="void"
              ref={voidRef}
              onClick={() => setConfirming("void")}
              disabled={isPending}
              title="Release the reserved funds: terminal"
              variant="danger"
              size="sm"
            >
              Void
            </Button>
          </>
        ))}

      {status === "PENDING_SETTLEMENT" && (
        <>
          <Button
            onClick={() =>
              run("eCheck settled", () =>
                settleCaptureAction(paymentId, "complete"),
              )
            }
            disabled={isPending}
            title="Simulate the eCheck clearing: fires PAYMENT.CAPTURE.COMPLETED"
            variant="default"
            size="sm"
          >
            Settle
          </Button>
          <Button
            onClick={() =>
              run("Settlement failure simulated", () =>
                settleCaptureAction(paymentId, "deny"),
              )
            }
            disabled={isPending}
            title="Simulate the eCheck bouncing: fires PAYMENT.CAPTURE.DENIED"
            variant="danger"
            size="sm"
          >
            Fail settlement
          </Button>
        </>
      )}

      {refundable &&
        (confirming === "refund" ? (
          <>
            <span id={refundQuestionId} className="text-[11px] text-red-400">
              Refund this capture? It cannot be undone.
            </span>
            <label className="sr-only" htmlFor={refundAmountId}>
              Refund amount
            </label>
            <input
              ref={refundAmountRef}
              id={refundAmountId}
              type="number"
              min="0.01"
              step="0.01"
              max={remaining}
              value={refundValue}
              onChange={(e) => setRefundValue(e.target.value)}
              aria-describedby={refundQuestionId}
              className="w-20 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 font-mono text-[11px] text-zinc-200 focus:outline-none focus:ring-1 focus:ring-red-800"
            />
            <Button
              ref={keepRef}
              onClick={() => {
                returnTo.current = "refund";
                setConfirming(null);
              }}
              variant="default"
              size="sm"
              aria-describedby={refundQuestionId}
            >
              Keep
            </Button>
            <Button
              onClick={() => {
                const parsed = Number(refundValue);
                if (!Number.isFinite(parsed) || parsed <= 0) {
                  toast.error("Enter a refund amount greater than zero");
                  return;
                }
                if (parsed > remaining + 0.001) {
                  toast.error(
                    `Only ${remaining.toFixed(2)} remains refundable`,
                  );
                  return;
                }
                run(`Refunded ${parsed.toFixed(2)}`, () =>
                  refundOrderAction(paymentId, parsed),
                );
              }}
              disabled={isPending}
              variant="danger"
              size="sm"
              aria-describedby={refundQuestionId}
            >
              Yes, refund
            </Button>
          </>
        ) : (
          <Button
            ref={refundRef}
            onClick={() => {
              setRefundValue(remaining.toFixed(2));
              setConfirming("refund");
            }}
            disabled={isPending}
            title="Refund the capture, fully or partially: fires PAYMENT.CAPTURE.REFUNDED with the refund amount"
            variant="danger"
            size="sm"
          >
            {status === "PARTIALLY_REFUNDED" ? "Refund more" : "Refund"}
          </Button>
        ))}

      {terminal && <NoActions />}
    </RowActionCell>
  );
}
