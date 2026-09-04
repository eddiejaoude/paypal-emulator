/**
 * The lookup tables the page hands down, collapsed. Presentational: the open
 * state lives with the rail's navigation in the Test Lab root, which has to
 * open this row when a rail link points into it.
 */

import React from "react";
import { IconChevron } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";

/** The id the rail links to, and the section renders. */
export const REFERENCE_ID = "sandbox-reference";

// ─── Reference row ────────────────────────────────────────────────────────────

/**
 * The lookup tables, collapsed. Same shape as the scripted-scenarios row
 * above it: a summary line that says what is inside, one click away.
 */
export function ReferenceSection({
  summary,
  open,
  onToggle,
  children,
}: {
  summary: string;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <section
      id={REFERENCE_ID}
      className="scroll-mt-6 rounded-lg border border-zinc-800 bg-zinc-900"
    >
      <Button
        variant="ghost"
        size="none"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls="sandbox-reference-panel"
        className="w-full gap-3 px-5 py-4 text-left hover:bg-zinc-800/40"
      >
        <span className="text-zinc-500">
          <IconChevron open={open} />
        </span>
        <span className="flex-1">
          <span className="block text-sm font-semibold text-zinc-100">
            Reference
          </span>
          <span className="mt-0.5 block text-xs text-zinc-400">{summary}</span>
        </span>
        <span className="flex-shrink-0 text-xs text-zinc-400">
          {open ? "Hide" : "Show"}
        </span>
      </Button>
      {open && (
        <div
          id="sandbox-reference-panel"
          className="flex flex-col gap-6 border-t border-zinc-800 p-5"
        >
          {children}
        </div>
      )}
    </section>
  );
}
