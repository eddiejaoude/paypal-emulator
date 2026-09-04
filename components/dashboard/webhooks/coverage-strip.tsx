/**
 * The page's numbers: the four delivery tiles, and directly under them the
 * server-rendered handler-coverage panel they summarise — a collapsible chip
 * strip, so the endpoints and the event feed below get the full page width.
 */

import React from "react";

export function CoverageStrip({
  total,
  delivered,
  failed,
  blocked,
  coverage,
}: {
  /** Total events across all pages. */
  total: number;
  delivered: number;
  failed: number;
  /**
   * Deliveries Studio refused to forward — never mixed into `failed`, which
   * means "your handler didn't accept it".
   */
  blocked: number;
  /** Server-rendered handler-coverage panel (RSC passed through as a slot). */
  coverage?: React.ReactNode;
}) {
  return (
    <>
      {/* Stats */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
          <p className="text-xs text-zinc-400">Total Events</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-zinc-50">
            {total}
          </p>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
          <p className="text-xs text-zinc-400">Delivered</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-green-400">
            {delivered}
          </p>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
          <p className="text-xs text-zinc-400">Failed</p>
          <p
            className={`mt-2 font-mono text-2xl font-semibold ${failed > 0 ? "text-red-400" : "text-zinc-50"}`}
          >
            {failed}
          </p>
        </div>
        <div
          className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4"
          title="Deliveries Studio refused to forward because they failed signature verification. Not handler failures — your app never saw them."
        >
          <p className="text-xs text-zinc-400">Blocked</p>
          <p
            className={`mt-2 font-mono text-2xl font-semibold ${blocked > 0 ? "text-orange-400" : "text-zinc-50"}`}
          >
            {blocked}
          </p>
        </div>
      </div>

      {/* Handler coverage (server-rendered slot) — a collapsible chip strip
            directly under the stat cards it summarises, so the endpoints and
            the event feed below it get the full width of the page. */}
      {coverage}
    </>
  );
}
