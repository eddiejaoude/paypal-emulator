"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { simulateDispute } from "@/app/actions/dispute";

interface Props {
  /** COMPLETED orders eligible for a dispute. */
  orders: Array<{ id: string; label: string }>;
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
  { value: "UNAUTHORISED", label: "Unauthorised transaction" },
  { value: "CREDIT_NOT_PROCESSED", label: "Credit not processed" },
  { value: "DUPLICATE_TRANSACTION", label: "Duplicate transaction" },
  { value: "INCORRECT_AMOUNT", label: "Incorrect amount" },
  { value: "OTHER", label: "Other" },
];

/**
 * "The buyer disputes a payment" — pick a captured order and a reason;
 * Studio opens the dispute and fires CUSTOMER.DISPUTE.CREATED at your
 * handler, exactly like the .79 magic amount does automatically.
 */
export function SimulateDisputeForm({ orders }: Props) {
  const router = useRouter();
  const [orderId, setOrderId] = useState(orders[0]?.id ?? "");
  const [reason, setReason] = useState(REASONS[0].value);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    startTransition(async () => {
      const result = await simulateDispute(orderId, reason);
      if (!result.success) {
        setError(result.error ?? "Simulation failed");
        return;
      }
      router.refresh();
    });
  }

  if (orders.length === 0) {
    return (
      <p className="text-xs text-zinc-500">
        No captured payments to dispute yet — capture an order first (Sandbox
        page, or your own app against the emulator).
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
            <option key={o.id} value={o.id}>
              {o.label}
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
      <button
        type="submit"
        disabled={isPending}
        className="rounded border border-blue-800/60 bg-blue-950/40 px-3 py-1.5 text-xs font-medium text-blue-400 transition-colors hover:bg-blue-900/40 disabled:cursor-wait disabled:opacity-50"
      >
        {isPending ? "Opening…" : "Open dispute"}
      </button>
      {error && <p className="basis-full text-xs text-red-400">{error}</p>}
    </form>
  );
}
