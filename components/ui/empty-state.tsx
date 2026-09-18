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
 * refunded or voided payment, or a resolved dispute.
 *
 * One home for one word, because five cells render this state
 * (components/dashboard/invoice-actions.tsx, payout-actions.tsx twice,
 * payment-actions.tsx and dispute-actions.tsx) and each of them used to
 * render a bare em dash. A
 * dash is never a value: in an "Actions" column it announces as nothing at
 * all, so a screen reader user heard the column header and then silence,
 * with no way to tell an inert row from a row whose buttons failed to
 * render. The word says there is nothing to do.
 *
 * Lower case and 11px to match the other two fragments this column shows,
 * NoActionsNote's "awaiting buyer" and "emulator only" in
 * components/dashboard/payment-actions.tsx.
 */
export function NoActions() {
  return <span className="text-[11px] text-zinc-400">no actions</span>;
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
