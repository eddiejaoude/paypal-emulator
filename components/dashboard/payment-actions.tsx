"use client";

import { useState, useTransition } from "react";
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
import { Button } from "@/components/ui/button";
import { actionLink, actionMessage, useToast } from "@/components/ui/toast";
import type { Order, PaymentStatus } from "@/types";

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
  /** Offline mode: PENDING rows can send the developer to buyer approval. */
  offline: boolean;
}

type Confirming = "refund" | "void" | null;

/**
 * Per-payment money actions. Capture/authorize act immediately; refund and
 * void are terminal (no undo on real PayPal) so they take a two-step
 * confirm. Everything stops propagation — the row itself toggles the
 * timeline on click.
 */
export function PaymentActions({
  paymentId,
  status,
  intent,
  amount,
  refundedAmount = 0,
  offline,
}: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const toast = useToast();
  const [isPending, startTransition] = useTransition();
  const [confirming, setConfirming] = useState<Confirming>(null);
  const remaining = Math.round((amount - refundedAmount) * 100) / 100;
  const [refundValue, setRefundValue] = useState("");

  /**
   * Every money action reports, both ways: the row's new status alone never
   * says which webhook the developer's handler is about to receive, and a
   * failure that only changes nothing is indistinguishable from a no-op.
   * `headline` says what happened; the action supplies the event name and
   * the row it touched.
   */
  function run(headline: string, action: () => Promise<OrderActionResult>) {
    setConfirming(null);
    startTransition(async () => {
      const result = await action();
      if (result.success) {
        const link = actionLink(result);
        toast.success(actionMessage(headline, result), {
          // These same buttons sit ON the payment's own page; a link back to
          // the page you are already looking at is noise.
          link: link && link.href !== pathname ? link : undefined,
        });
      } else {
        toast.error(result.error ?? "Action failed");
      }
      router.refresh();
    });
  }

  const terminal =
    status === "REFUNDED" || status === "DECLINED" || status === "VOIDED";
  const refundable = status === "COMPLETED" || status === "PARTIALLY_REFUNDED";

  return (
    <span
      className="inline-flex flex-wrap items-center gap-1.5"
      onClick={(e) => e.stopPropagation()}
    >
      {status === "PENDING" &&
        (offline ? (
          // The required next step, not a detour: a PENDING order does
          // nothing until the buyer consents, so this carries the primary
          // button weight rather than reading as body-copy. router.push
          // keeps the soft navigation the dashboard's (...)approve
          // interception needs to open it as an overlay.
          <Button
            onClick={() =>
              router.push(`/approve?token=${encodeURIComponent(paymentId)}`)
            }
            title="Open the buyer approval page for this order"
            variant="primary"
            size="sm"
          >
            Approve →
          </Button>
        ) : (
          <span className="text-[11px] text-zinc-400">awaiting buyer</span>
        ))}

      {status === "APPROVED" &&
        (intent === "AUTHORIZE" ? (
          <Button
            onClick={() =>
              run("Funds reserved", () => authorizeOrderAction(paymentId))
            }
            disabled={isPending}
            title="Reserve the funds — fires PAYMENT.AUTHORIZATION.CREATED"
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
            title="Capture the payment — fires PAYMENT.CAPTURE.COMPLETED"
            variant="default"
            size="sm"
          >
            Capture
          </Button>
        ))}

      {status === "AUTHORIZED" &&
        (confirming === "void" ? (
          <>
            <span className="text-[11px] text-red-400">
              Void — releases the funds?
            </span>
            <Button
              onClick={() => setConfirming(null)}
              variant="default"
              size="sm"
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
              title="Move the reserved funds — fires PAYMENT.CAPTURE.COMPLETED"
              variant="default"
              size="sm"
            >
              Capture
            </Button>
            <Button
              onClick={() => setConfirming("void")}
              disabled={isPending}
              title="Release the reserved funds — terminal"
              variant="danger"
              size="sm"
            >
              Void
            </Button>
          </>
        ))}

      {status === "PENDING_SETTLEMENT" && offline && (
        <>
          <Button
            onClick={() =>
              run("eCheck settled", () =>
                settleCaptureAction(paymentId, "complete"),
              )
            }
            disabled={isPending}
            title="Simulate the eCheck clearing — fires PAYMENT.CAPTURE.COMPLETED"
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
            title="Simulate the eCheck bouncing — fires PAYMENT.CAPTURE.DENIED"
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
            <span className="text-[11px] text-red-400">Refund — no undo?</span>
            <input
              type="number"
              min="0.01"
              step="0.01"
              max={remaining}
              value={refundValue}
              onChange={(e) => setRefundValue(e.target.value)}
              aria-label="Refund amount"
              className="w-20 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 font-mono text-[11px] text-zinc-200 focus:outline-none focus:ring-1 focus:ring-red-800"
            />
            <Button
              onClick={() => setConfirming(null)}
              variant="default"
              size="sm"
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
            >
              Yes, refund
            </Button>
          </>
        ) : (
          <Button
            onClick={() => {
              setRefundValue(remaining.toFixed(2));
              setConfirming("refund");
            }}
            disabled={isPending}
            title="Refund the capture, fully or partially — fires PAYMENT.CAPTURE.REFUNDED with the refund amount"
            variant="danger"
            size="sm"
          >
            {status === "PARTIALLY_REFUNDED" ? "Refund more" : "Refund"}
          </Button>
        ))}

      {terminal && <span className="text-[11px] text-zinc-400">—</span>}
    </span>
  );
}
