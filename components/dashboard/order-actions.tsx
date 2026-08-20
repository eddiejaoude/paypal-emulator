"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  captureOrderAction,
  refundOrderAction,
  authorizeOrderAction,
  captureAuthorizationAction,
  voidAuthorizationAction,
  type OrderActionResult,
} from "@/app/actions/order";
import type { Order } from "@/types";

interface Props {
  orderId: string;
  status: Order["status"];
  intent: Order["intent"];
  /** Offline mode: PENDING rows can link to the buyer approval page. */
  offline: boolean;
}

const BTN =
  "rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] text-zinc-300 transition-colors hover:bg-zinc-700 hover:text-zinc-100 disabled:cursor-wait disabled:opacity-50";
const BTN_DANGER =
  "rounded border border-red-900/50 px-2 py-1 text-[11px] text-red-400 transition-colors hover:border-red-800 hover:bg-red-950/30 disabled:cursor-wait disabled:opacity-50";

type Confirming = "refund" | "void" | null;

/**
 * Per-order money actions. Capture/authorize act immediately; refund and
 * void are terminal (no undo on real PayPal) so they take a two-step
 * confirm. Everything stops propagation — the row itself toggles the
 * timeline on click.
 */
export function OrderActions({ orderId, status, intent, offline }: Props) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [error, setError] = useState<string | null>(null);

  function run(action: () => Promise<OrderActionResult>) {
    setError(null);
    setConfirming(null);
    startTransition(async () => {
      const result = await action();
      if (!result.success) setError(result.error ?? "Action failed");
      router.refresh();
    });
  }

  const terminal =
    status === "REFUNDED" || status === "DECLINED" || status === "VOIDED";

  return (
    <span
      className="inline-flex flex-wrap items-center gap-1.5"
      onClick={(e) => e.stopPropagation()}
    >
      {status === "PENDING" &&
        (offline ? (
          <Link
            href={`/approve?token=${encodeURIComponent(orderId)}`}
            className="text-[11px] text-blue-400 underline underline-offset-2 hover:text-blue-300"
            title="Open the buyer approval page for this order"
          >
            Approve →
          </Link>
        ) : (
          <span className="text-[11px] text-zinc-500">awaiting buyer</span>
        ))}

      {status === "APPROVED" &&
        (intent === "AUTHORIZE" ? (
          <button
            type="button"
            onClick={() => run(() => authorizeOrderAction(orderId))}
            disabled={isPending}
            title="Reserve the funds — fires PAYMENT.AUTHORIZATION.CREATED"
            className={BTN}
          >
            Authorize
          </button>
        ) : (
          <button
            type="button"
            onClick={() => run(() => captureOrderAction(orderId))}
            disabled={isPending}
            title="Capture the payment — fires PAYMENT.CAPTURE.COMPLETED"
            className={BTN}
          >
            Capture
          </button>
        ))}

      {status === "AUTHORIZED" &&
        (confirming === "void" ? (
          <>
            <span className="text-[11px] text-red-400">
              Void — releases the funds?
            </span>
            <button
              type="button"
              onClick={() => setConfirming(null)}
              className={BTN}
            >
              Keep
            </button>
            <button
              type="button"
              onClick={() => run(() => voidAuthorizationAction(orderId))}
              disabled={isPending}
              className={BTN_DANGER}
            >
              Yes, void
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={() => run(() => captureAuthorizationAction(orderId))}
              disabled={isPending}
              title="Move the reserved funds — fires PAYMENT.CAPTURE.COMPLETED"
              className={BTN}
            >
              Capture
            </button>
            <button
              type="button"
              onClick={() => setConfirming("void")}
              disabled={isPending}
              title="Release the reserved funds — terminal"
              className={BTN_DANGER}
            >
              Void
            </button>
          </>
        ))}

      {status === "COMPLETED" &&
        (confirming === "refund" ? (
          <>
            <span className="text-[11px] text-red-400">Refund — no undo?</span>
            <button
              type="button"
              onClick={() => setConfirming(null)}
              className={BTN}
            >
              Keep
            </button>
            <button
              type="button"
              onClick={() => run(() => refundOrderAction(orderId))}
              disabled={isPending}
              className={BTN_DANGER}
            >
              Yes, refund
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => setConfirming("refund")}
            disabled={isPending}
            title="Refund the full capture — fires PAYMENT.CAPTURE.REFUNDED. Terminal."
            className={BTN_DANGER}
          >
            Refund
          </button>
        ))}

      {terminal && <span className="text-[11px] text-zinc-500">—</span>}

      {error && (
        <span className="basis-full text-[11px] text-red-400">{error}</span>
      )}
    </span>
  );
}
