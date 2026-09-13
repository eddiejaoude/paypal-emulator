/** The lookup tables rendered as the Test Lab's Reference task. */

import React from "react";

// ─── Reference task ───────────────────────────────────────────────────────────

/**
 * The reference stays mounted with the other task panels. The selected tab
 * already controls its visibility, so another disclosure here would make the
 * user click twice to reach the lookup tables.
 */
export function ReferenceSection({ children }: { children: React.ReactNode }) {
  return (
    <section className="rounded-lg border border-zinc-800 bg-zinc-900">
      <div className="border-b border-zinc-800 px-5 py-4">
        <h2 className="text-sm font-semibold text-zinc-100">Reference</h2>
        <p className="mt-0.5 text-xs text-zinc-400">
          Lookup values and failure triggers for the current Test Lab target.
        </p>
      </div>
      <div className="flex flex-col gap-6 p-5">{children}</div>
    </section>
  );
}
