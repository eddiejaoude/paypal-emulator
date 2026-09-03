"use client";

import { useState } from "react";
import { IconChevron } from "@/components/ui/icons";

/**
 * The expandable half of the Handler Coverage strip: the chip row above it is
 * always visible, the 20 per-type cards only when asked for. Collapsed by
 * default so the strip stays a few lines tall and the event feed below it —
 * the page's primary content — keeps the full width of the page (#103).
 *
 * A native `<details>`/`<summary>` carries the keyboard contract for free —
 * the summary is focusable and Enter/Space toggle it. The component is a
 * client one only so the chevron can mirror the disclosure's state, the same
 * way the docs nav's disclosure does.
 */
export function CoverageDisclosure({
  children,
}: {
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);

  return (
    <details
      data-testid="coverage-detail"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className="border-t border-zinc-800"
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-2.5 text-xs font-medium text-zinc-400 transition-colors hover:text-zinc-200 [&::-webkit-details-marker]:hidden">
        <IconChevron open={open} className="text-zinc-500" />
        {open ? "Hide per-type detail" : "Show per-type detail"}
      </summary>
      {children}
    </details>
  );
}
