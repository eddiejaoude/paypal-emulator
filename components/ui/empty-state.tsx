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
  message,
  hint,
}: {
  message: string;
  hint?: React.ReactNode;
}) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-12 text-center">
      <p className="text-sm text-zinc-400">{message}</p>
      {hint && <p className="mt-1 text-xs text-zinc-400">{hint}</p>}
    </div>
  );
}
