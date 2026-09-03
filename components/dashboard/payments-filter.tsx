"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { PAGE_SEARCH_ATTR } from "@/lib/use-key-sequence";

interface Props {
  initialQ: string;
  initialFrom: string;
  initialTo: string;
}

const INPUT =
  "rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 placeholder:text-zinc-400 outline-none transition-colors focus:border-zinc-500";

/**
 * Search + date-range filters for the Payments table. Filters live in the URL
 * (?q=&from=&to=) so they survive refreshes, deep-link, and compose with
 * pagination — applying always resets to page 1.
 */
export function PaymentsFilter({ initialQ, initialFrom, initialTo }: Props) {
  const router = useRouter();
  const [q, setQ] = useState(initialQ);
  const [from, setFrom] = useState(initialFrom);
  const [to, setTo] = useState(initialTo);

  const hasActiveFilters = !!(initialQ || initialFrom || initialTo);

  function apply(e: React.FormEvent) {
    e.preventDefault();
    const params = new URLSearchParams();
    if (q.trim()) params.set("q", q.trim());
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    const query = params.toString();
    router.push(`/dashboard/payments${query ? `?${query}` : ""}`);
  }

  function clear() {
    setQ("");
    setFrom("");
    setTo("");
    router.push("/dashboard/payments");
  }

  return (
    <form
      onSubmit={apply}
      className="flex flex-wrap items-end gap-3 rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-3"
    >
      <div className="flex min-w-[220px] flex-1 flex-col gap-1">
        <label
          htmlFor="payments-filter-q"
          className="text-[11px] font-medium text-zinc-400"
        >
          Search
        </label>
        <input
          id="payments-filter-q"
          type="text"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Payment ID, customer email, or name…"
          className={INPUT}
          // `/` from anywhere on the page focuses this box (#102).
          {...{ [PAGE_SEARCH_ATTR]: "" }}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label
          htmlFor="payments-filter-from"
          className="text-[11px] font-medium text-zinc-400"
        >
          From
        </label>
        <input
          id="payments-filter-from"
          type="date"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
          className={`${INPUT} [color-scheme:dark]`}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label
          htmlFor="payments-filter-to"
          className="text-[11px] font-medium text-zinc-400"
        >
          To
        </label>
        <input
          id="payments-filter-to"
          type="date"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          className={`${INPUT} [color-scheme:dark]`}
        />
      </div>
      <div className="flex items-center gap-2">
        <button
          type="submit"
          className="rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 transition-colors hover:bg-zinc-700"
        >
          Apply
        </button>
        {hasActiveFilters && (
          <button
            type="button"
            onClick={clear}
            className="rounded border border-zinc-800 px-3 py-1.5 text-xs text-zinc-400 transition-colors hover:text-zinc-300"
          >
            Clear
          </button>
        )}
      </div>
    </form>
  );
}
