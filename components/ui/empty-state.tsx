/**
 * Shared empty states. Server-safe (no hooks) so both server pages and
 * client components can use them.
 *
 * The convention across the dashboard: data tables ALWAYS render (headers +
 * footer), and a table with no rows shows one EmptyRow spanning its columns.
 * Non-table sections (card grids, timelines, lists) use EmptyPanel instead.
 * Reserve dashed borders for "awaiting your action" placeholders (e.g. the
 * Sandbox response viewer) — never for missing data.
 */

import { cn } from "@/lib/cn";

export function EmptyRow({
  colSpan,
  message,
  hint,
}: {
  colSpan: number;
  message: string;
  /** A node, not just a string: some hints carry the way out as a link. */
  hint?: React.ReactNode;
}) {
  return (
    <tr>
      <td colSpan={colSpan} className="px-5 py-12 text-center">
        <p className="text-sm text-zinc-400">{message}</p>
        {hint && <p className="mt-1 text-xs text-zinc-400">{hint}</p>}
      </td>
    </tr>
  );
}

/**
 * The Actions cell of a row that has nothing left to act on: a paid or
 * cancelled invoice, a finished payout batch, a claimed payout item, a
 * refunded or voided payment, a resolved dispute, or a Transaction Search
 * reporting row.
 *
 * One home for one word, because six cells render this state
 * (components/dashboard/invoice-actions.tsx, payout-actions.tsx twice,
 * payment-actions.tsx, dispute-actions.tsx and payments-client.tsx) and each
 * of them used to render a bare em dash. A
 * dash is never a value: in an "Actions" column it announces as nothing at
 * all, so a screen reader user heard the column header and then silence,
 * with no way to tell an inert row from a row whose buttons failed to
 * render. The word says there is nothing to do.
 *
 * `reason` is for a row whose reader needs to know WHY nothing is offered,
 * not only that nothing is: a reporting row's id is a transaction_id, which
 * PayPal Emulator never sends to an order or capture endpoint (#482). With a reason,
 * the word becomes a tab stop and the reason is shown the way
 * PaymentProvenanceChip in components/dashboard/payment-provenance.tsx shows
 * its explanation in the same table: hover-only (a `title`) never reaches a
 * sighted keyboard user, so the focusable word carries the reason as
 * visually hidden text and a CSS tooltip shows it on hover or focus. The
 * tooltip is `aria-hidden`, so the sentence is announced once. It opens to
 * the LEFT, vertically centered on the word: this cell sits in the last
 * column of an `overflow-x-auto` scroller, which clips anything placed above
 * the first row, below the last, or past the right edge. Without a reason
 * the word is plain text, so the other cells gain no tab stop.
 *
 * Lower case and 11px to match the other two fragments this column shows,
 * NoActionsNote's "awaiting buyer" and "emulator only" in
 * components/dashboard/payment-actions.tsx.
 */
export function NoActions({ reason }: { reason?: string }) {
  if (!reason) {
    return <span className="text-[11px] text-zinc-400">no actions</span>;
  }
  return (
    <span className="group relative inline-block text-[11px] text-zinc-400">
      <span
        tabIndex={0}
        className="inline-block rounded-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
      >
        no actions
        <span className="sr-only">. {reason}</span>
      </span>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute right-full top-1/2 z-20 mr-3 w-max max-w-[28rem] -translate-y-1/2 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-left text-xs font-normal leading-snug text-zinc-300 opacity-0 shadow-lg transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 motion-reduce:transition-none"
      >
        {reason}
      </span>
    </span>
  );
}

export function EmptyPanel({
  title,
  message,
  hint,
  action,
}: {
  /** A heading above the message, for a panel that also onboards. */
  title?: string;
  message: string;
  hint?: React.ReactNode;
  /** The control that resolves the empty state, per the house empty-state rule. */
  action?: React.ReactNode;
}) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-12 text-center">
      {title && <h2 className="text-sm font-medium text-zinc-100">{title}</h2>}
      <p className={cn("text-sm text-zinc-400", title && "mt-2")}>{message}</p>
      {hint && <p className="mt-1 text-xs text-zinc-400">{hint}</p>}
      {action && (
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          {action}
        </div>
      )}
    </div>
  );
}
