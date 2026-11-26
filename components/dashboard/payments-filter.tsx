"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { PAGE_SEARCH_ATTR } from "@/lib/use-key-sequence";
import { Button, ButtonLink } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { updateTransactionFilters } from "@/app/actions/sync";
import {
  describeTransactionFilters,
  TRANSACTION_STATUS_OPTIONS,
  TRANSACTION_TYPE_OPTIONS,
  type TransactionSearchFilters,
} from "@/lib/transaction-filters";
import type {
  PaymentFacets,
  PaymentFilters,
  PaymentKind,
} from "@/lib/sync-store";
import { useServerAction } from "@/components/ui/use-server-action";

const PAYMENTS_PATH = "/dashboard/payments";

/**
 * The URL parameters that carry `filters`, in one place for every link that
 * has to keep them: the chips, the search form, pagination and "Go to page
 * 1". `kind` travels as `?type=`, the Type column's word for it.
 */
export function paymentFilterParams(
  filters: PaymentFilters,
): Record<string, string> {
  const params: Record<string, string> = {};
  if (filters.q) params.q = filters.q;
  if (filters.from) params.from = filters.from;
  if (filters.to) params.to = filters.to;
  if (filters.status) params.status = filters.status;
  if (filters.kind) params.type = filters.kind;
  if (filters.currency) params.currency = filters.currency;
  return params;
}

/** The first page of the Payments table under `filters`. */
export function paymentsHref(filters: PaymentFilters): string {
  const query = new URLSearchParams(paymentFilterParams(filters)).toString();
  return query ? `${PAYMENTS_PATH}?${query}` : PAYMENTS_PATH;
}

const KIND_LABELS: Record<PaymentKind, string> = {
  order: "Order",
  transaction: "Transaction",
};

interface Props {
  /** The filters in the URL, already validated by the page. */
  filters: PaymentFilters;
  /** The statuses and kinds the table holds, offered as chips. */
  facets: PaymentFacets;
  /**
   * The PayPal-side Transaction Search filters the next sync will send —
   * stored settings, not URL state, because they narrow what PayPal RETURNS
   * rather than what this table shows.
   */
  syncFilters: TransactionSearchFilters;
  /** Currencies present in the stored rows: chips, and sync options. */
  currencies: string[];
  /** On the emulator there is no sync, so there is no sync scope to set. */
  offline: boolean;
}

const INPUT =
  "rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 placeholder:text-zinc-400 outline-none transition-colors focus:border-zinc-500";

const LABEL = "text-[11px] font-medium text-zinc-400";

/**
 * Search, date-range and chip filters for the Payments table, and the three
 * Transaction Search filters the next sync sends to PayPal.
 *
 * The two halves are deliberately separated on screen, because they act at
 * different times: the search, dates and chips filter the rows PayPal
 * Emulator already has (in the URL, so they survive a refresh and
 * deep-link), while the sync scope is sent to PayPal on the NEXT sync and
 * decides which rows PayPal Emulator fetches at all. The sync scope is
 * therefore folded away under a summary of what is stored, and absent
 * offline, where nothing is synced (#1193).
 */
export function PaymentsFilter({
  filters,
  facets,
  syncFilters,
  currencies,
  offline,
}: Props) {
  const router = useRouter();
  const initialQ = filters.q ?? "";
  const initialFrom = filters.from ?? "";
  const initialTo = filters.to ?? "";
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

  const hasActiveFilters = Object.keys(paymentFilterParams(filters)).length > 0;

  function apply(e: React.FormEvent) {
    e.preventDefault();
    // The chips are links, not inputs, so the form carries them across
    // from the URL: a search must not silently drop a status the table is
    // narrowed to.
    router.push(
      paymentsHref({
        ...filters,
        q: q.trim() || undefined,
        from: from || undefined,
        to: to || undefined,
      }),
    );
  }

  function clear() {
    setQ("");
    setFrom("");
    setTo("");
    router.push(PAYMENTS_PATH);
  }

  // The active value is offered even when no stored row holds it any more,
  // so a deep link to it shows which chip is on and how to turn it off.
  const withActive = <T extends string>(values: readonly T[], active?: T) =>
    active && !values.includes(active) ? [...values, active] : [...values];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-3">
        <form onSubmit={apply} className="flex flex-wrap items-end gap-3">
          <div className="flex min-w-[220px] flex-1 flex-col gap-1">
            <label htmlFor="payments-filter-q" className={LABEL}>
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
            <label htmlFor="payments-filter-from" className={LABEL}>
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
            <label htmlFor="payments-filter-to" className={LABEL}>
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
        <ChipGroup
          id="payments-chips-status"
          label="Status"
          active={filters.status}
          options={withActive(facets.statuses, filters.status).map((value) => ({
            value,
            label: value,
            href: paymentsHref({ ...filters, status: value }),
          }))}
          anyHref={paymentsHref({ ...filters, status: undefined })}
        />
        <ChipGroup
          id="payments-chips-type"
          label="Type"
          active={filters.kind}
          options={withActive(facets.kinds, filters.kind).map((value) => ({
            value,
            label: KIND_LABELS[value],
            href: paymentsHref({ ...filters, kind: value }),
          }))}
          anyHref={paymentsHref({ ...filters, kind: undefined })}
        />
        <ChipGroup
          id="payments-chips-currency"
          label="Currency"
          active={filters.currency}
          options={withActive(currencies, filters.currency).map((value) => ({
            value,
            label: value,
            href: paymentsHref({ ...filters, currency: value }),
          }))}
          anyHref={paymentsHref({ ...filters, currency: undefined })}
        />
      </div>
      {!offline && (
        <details>
          <summary className="w-fit cursor-pointer rounded px-1 py-1 text-xs font-medium text-zinc-300 hover:text-zinc-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500">
            PayPal sync scope: {describeTransactionFilters(syncFilters)}
          </summary>
          <div className="mt-2">
            <SyncFilters initial={syncFilters} currencies={currencies} />
          </div>
        </details>
      )}
    </div>
  );
}

/**
 * One row of filter chips: "Any", then a link per value. Links rather than
 * toggles because each chip IS a URL (the Requests page's views, the same
 * shape), so Back, a new tab and a shared link all work. Exactly one chip is
 * current. A group with fewer than two values has nothing to choose between
 * and is left out, unless it is the filter in force, which must stay
 * visible so it can be cleared.
 */
function ChipGroup({
  id,
  label,
  active,
  options,
  anyHref,
}: {
  id: string;
  label: string;
  active: string | undefined;
  options: { value: string; label: string; href: string }[];
  anyHref: string;
}) {
  if (options.length < 2 && !active) return null;
  const chips = [{ value: undefined, label: "Any", href: anyHref }, ...options];
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <p id={id} className={`${LABEL} w-16`}>
        {label}
      </p>
      <ul aria-labelledby={id} className="flex flex-wrap items-center gap-2">
        {chips.map((chip) => {
          const current = chip.value === active;
          return (
            <li key={chip.value ?? ""}>
              <ButtonLink
                href={chip.href}
                variant={current ? "primary" : "default"}
                pill
                aria-current={current ? "page" : undefined}
                // Weight as well as hue marks the current chip, so it does
                // not rest on color alone.
                className={`min-h-6 ${current ? "font-semibold" : ""}`}
              >
                {chip.label}
              </ButtonLink>
            </li>
          );
        })}
      </ul>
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
