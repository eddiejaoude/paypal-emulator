"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { PAGE_SEARCH_ATTR } from "@/lib/use-key-sequence";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { updateTransactionFilters } from "@/app/actions/sync";
import {
  describeTransactionFilters,
  TRANSACTION_STATUS_OPTIONS,
  TRANSACTION_TYPE_OPTIONS,
  type TransactionSearchFilters,
} from "@/lib/transaction-filters";
import { useServerAction } from "@/components/ui/use-server-action";

interface Props {
  initialQ: string;
  initialFrom: string;
  initialTo: string;
  /**
   * The PayPal-side Transaction Search filters the next sync will send —
   * stored settings, not URL state, because they narrow what PayPal RETURNS
   * rather than what this table shows.
   */
  syncFilters: TransactionSearchFilters;
  /** Currencies present in the stored rows, offered beside "any". */
  currencies: string[];
}

const INPUT =
  "rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 placeholder:text-zinc-400 outline-none transition-colors focus:border-zinc-500";

/**
 * Search + date-range filters for the Payments table, and the three
 * Transaction Search filters the next sync sends to PayPal.
 *
 * The two halves are deliberately separated on screen, because they act at
 * different times: `?q=&from=&to=` filter the rows PayPal Emulator already has (in the
 * URL, so they survive a refresh and deep-link), while status / type /
 * currency are sent to PayPal on the NEXT sync and decide which rows PayPal Emulator
 * fetches at all. Presenting them as one set of filters would promise that
 * changing a status hides rows now, which it cannot.
 */
export function PaymentsFilter({
  initialQ,
  initialFrom,
  initialTo,
  syncFilters,
  currencies,
}: Props) {
  const router = useRouter();
  const [q, setQ] = useState(initialQ);
  const [from, setFrom] = useState(initialFrom);
  const [to, setTo] = useState(initialTo);

  // These three live in the URL, so the URL wins: Clear, a deep link, the
  // browser Back button and a revalidation all arrive as new props, and the
  // inputs have to show them or the filter chips disagree with the rows on
  // screen. Reconciled during render — React's way of resetting state from a
  // changed prop, without a setState-in-effect cascade. A NUL joiner because
  // none of the three values can contain one.
  const nextSeeded = `${initialQ}\0${initialFrom}\0${initialTo}`;
  const [seeded, setSeeded] = useState(nextSeeded);
  if (nextSeeded !== seeded) {
    setSeeded(nextSeeded);
    setQ(initialQ);
    setFrom(initialFrom);
    setTo(initialTo);
  }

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
    <div className="flex flex-col gap-3">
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
          <Button type="submit">Apply</Button>
          {hasActiveFilters && (
            <Button
              variant="ghost"
              onClick={clear}
              className="border border-zinc-800"
            >
              Clear
            </Button>
          )}
        </div>
      </form>
      <SyncFilters initial={syncFilters} currencies={currencies} />
    </div>
  );
}

/**
 * The three filters PayPal itself applies, saved as settings rather than put
 * in the URL: they take effect on the next sync, which is what the line under
 * them says.
 */
function SyncFilters({
  initial,
  currencies,
}: {
  initial: TransactionSearchFilters;
  currencies: string[];
}) {
  const [status, setStatus] = useState(initial.status ?? "");
  const [type, setType] = useState(initial.type ?? "");
  const [currency, setCurrency] = useState(initial.currency ?? "");
  const [saved, setSaved] = useState<TransactionSearchFilters | null>(null);
  const { run, isPending, error } = useServerAction({
    fallbackError:
      "PayPal Emulator could not save the sync filters. Reload the page to see which " +
      "are stored, then save again.",
  });

  // Same reconciliation as the URL-backed inputs above, for the same reason:
  // these three mirror stored settings, and a reset (or a save from another
  // tab) revalidates the page with new ones. `saved` is left alone — it is
  // this form's own acknowledgement of a save, not server state.
  const nextSeeded = `${initial.status ?? ""}\0${initial.type ?? ""}\0${initial.currency ?? ""}`;
  const [seeded, setSeeded] = useState(nextSeeded);
  if (nextSeeded !== seeded) {
    setSeeded(nextSeeded);
    setStatus(initial.status ?? "");
    setType(initial.type ?? "");
    setCurrency(initial.currency ?? "");
  }

  // Currencies PayPal could return but PayPal Emulator has never stored yet — a
  // filter must be selectable BEFORE the first row in it arrives, or it can
  // never be used to go and fetch one.
  const currencyOptions = [...new Set([...currencies, currency])]
    .filter(Boolean)
    .sort();

  function save() {
    run(() => updateTransactionFilters({ status, type, currency }), {
      onSuccess: (result) => {
        setSaved(result.filters);
        setStatus(result.filters.status ?? "");
        setType(result.filters.type ?? "");
        setCurrency(result.filters.currency ?? "");
      },
    });
  }

  return (
    <div
      className="flex flex-wrap items-end gap-3 rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-3"
      data-testid="sync-filters"
    >
      <div className="flex flex-col gap-1">
        <label
          htmlFor="txn-filter-status"
          className="text-[11px] font-medium text-zinc-400"
        >
          Transaction status
        </label>
        <Select
          id="txn-filter-status"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          className="mt-0 w-auto py-1.5 text-xs"
        >
          <option value="">Any status</option>
          {TRANSACTION_STATUS_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </Select>
      </div>
      <div className="flex flex-col gap-1">
        <label
          htmlFor="txn-filter-type"
          className="text-[11px] font-medium text-zinc-400"
        >
          Transaction type
        </label>
        <Select
          id="txn-filter-type"
          value={type}
          onChange={(e) => setType(e.target.value)}
          className="mt-0 w-auto py-1.5 text-xs"
        >
          <option value="">Any type</option>
          {TRANSACTION_TYPE_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </Select>
      </div>
      <div className="flex flex-col gap-1">
        <label
          htmlFor="txn-filter-currency"
          className="text-[11px] font-medium text-zinc-400"
        >
          Currency
        </label>
        <Select
          id="txn-filter-currency"
          value={currency}
          onChange={(e) => setCurrency(e.target.value)}
          className="mt-0 w-auto py-1.5 text-xs"
        >
          <option value="">Any currency</option>
          {currencyOptions.map((code) => (
            <option key={code} value={code}>
              {code}
            </option>
          ))}
        </Select>
      </div>
      <Button onClick={save} disabled={isPending}>
        {isPending ? "Saving…" : "Save sync filters"}
      </Button>
      <p className="w-full text-[11px] text-zinc-400">
        Sent to PayPal&apos;s Transaction Search on the next sync: they narrow
        what PayPal Emulator fetches, not what this table shows. Next sync:{" "}
        <span className="font-mono">
          {describeTransactionFilters(saved ?? { status, type, currency })}
        </span>
        .
      </p>
      {error && (
        <p className="w-full text-[11px] text-red-400" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
