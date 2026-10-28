"use client";

import { useState } from "react";
import { simulateDispute } from "@/app/actions/dispute";
import { Button } from "@/components/ui/button";
import { useServerAction } from "@/components/ui/use-server-action";
import { fmtCurrency } from "@/lib/format";
import type { CompletedOrderChoice } from "@/lib/sync-store";
import { customerLabelFor } from "@/types";

interface Props {
  /** COMPLETED orders eligible for a dispute. */
  orders: CompletedOrderChoice[];
}

const REASONS = [
  {
    value: "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
    label: "Item or service not received",
  },
  {
    value: "MERCHANDISE_OR_SERVICE_NOT_AS_DESCRIBED",
    label: "Not as described",
  },
  { value: "UNAUTHORISED", label: "Unauthorized transaction" },
  { value: "CREDIT_NOT_PROCESSED", label: "Credit not processed" },
  { value: "DUPLICATE_TRANSACTION", label: "Duplicate transaction" },
  { value: "INCORRECT_AMOUNT", label: "Incorrect amount" },
  { value: "OTHER", label: "Other" },
] as const;

/**
 * "The buyer disputes a payment" — pick a captured order and a reason;
 * PayPal Emulator opens the dispute and fires CUSTOMER.DISPUTE.CREATED at your
 * handler, exactly like the .79 magic amount does automatically.
 */
export function SimulateDisputeForm({ orders }: Props) {
  const [orderId, setOrderId] = useState(orders[0]?.id ?? "");
  // `as const` above makes REASONS a tuple, so [0] is a known element; the
  // state itself still holds any of the reasons the <select> can produce.
  const [reason, setReason] = useState<string>(REASONS[0].value);
  const { run, isPending, error } = useServerAction({
    fallbackError:
      "PayPal Emulator could not open that dispute. Check the Disputes page for a " +
      "new row, then simulate again.",
  });

  function submit(e: React.FormEvent) {
    e.preventDefault();
    run(() => simulateDispute(orderId, reason));
  }

  if (orders.length === 0) {
    return (
      <p className="text-xs text-zinc-400">
        No captured payments to dispute yet. Capture an order first (Test Lab,
        or your own app against the emulator).
      </p>
    );
  }

  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
      <div className="flex min-w-[240px] flex-col gap-1">
        <label
          htmlFor="dispute-order"
          className="text-[11px] font-medium text-zinc-400"
        >
          Captured payment
        </label>
        <select
          id="dispute-order"
          value={orderId}
          onChange={(e) => setOrderId(e.target.value)}
          className="rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 font-mono text-xs text-zinc-200 outline-none transition-colors focus:border-zinc-500"
        >
          {orders.map((o) => (
            // The customer as the Payments list names it: the payer's name,
            // else their email, else "unknown" (#1090). Only the order id
            // reaches simulateDispute, so the label carries no payload.
            <option key={o.id} value={o.id}>
              {`${o.id} · ${customerLabelFor(o)} · ${fmtCurrency(o.amount, o.currency)}`}
            </option>
          ))}
        </select>
      </div>
      <div className="flex flex-col gap-1">
        <label
          htmlFor="dispute-reason"
          className="text-[11px] font-medium text-zinc-400"
        >
          Reason
        </label>
        <select
          id="dispute-reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className="rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 outline-none transition-colors focus:border-zinc-500"
        >
          {REASONS.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
        </select>
      </div>
      <Button
        type="submit"
        variant="primary"
        disabled={isPending}
        className="font-medium"
      >
        {isPending ? "Opening…" : "Open dispute"}
      </Button>
      {error && <p className="basis-full text-xs text-red-400">{error}</p>}
    </form>
  );
}
