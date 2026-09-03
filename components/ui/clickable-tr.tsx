"use client";

import { useRouter } from "next/navigation";
import { useRovingRow } from "@/components/ui/roving-rows";

interface Props {
  href: string;
  children: React.ReactNode;
  className?: string;
  /** Accessible name for the row, e.g. "Open customer alice@example.com". */
  label?: string;
  /**
   * The row's position in its table body, for the `j`/`k` cursor. Wrap the
   * rows in a `RovingRowsProvider` and pass each row its map index; omit it
   * and the row is simply always in the tab order.
   */
  index?: number;
}

/**
 * A table row that navigates on click — and, from the keyboard, on Enter/Space
 * or the `j`/`k` cursor its `RovingRowsProvider` drives (#102).
 *
 * It is a focusable row with an accessible name, NOT `role="link"` (#24): a
 * table row cannot be a link with cells inside it. The real, middle-clickable
 * link is the first cell; this row is the large keyboard/mouse target over it.
 */
export function ClickableTr({
  href,
  children,
  className,
  label,
  index = 0,
}: Props) {
  const router = useRouter();
  const { rowRef, tabIndex, onFocus, onKeyDown } = useRovingRow({
    index,
    onOpen: () => router.push(href),
  });

  return (
    <tr
      ref={rowRef}
      tabIndex={tabIndex}
      onFocus={onFocus}
      aria-label={label}
      className={`cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500 ${className ?? ""}`}
      onClick={() => router.push(href)}
      onKeyDown={onKeyDown}
    >
      {children}
    </tr>
  );
}
