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
