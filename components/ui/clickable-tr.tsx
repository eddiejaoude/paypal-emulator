"use client";

import { useRouter } from "next/navigation";
import { RovingRow } from "@/components/ui/roving-rows";

interface Props {
  href: string;
  children: React.ReactNode;
  className?: string;
  /** Accessible name for the row, e.g. "Open customer alice@example.com". */
  label: string;
  /**
   * The row's position in its table body, for the `j`/`k` cursor. Wrap the
   * rows in a `RovingRowsProvider` and pass each row its map index; omit it
   * and the row is simply always in the tab order.
   */
  index?: number;
  /** The row's element id, for a link or a test that names one row. */
  id?: string;
}

/**
 * A table row that navigates to `href` — {@link RovingRow} for a SERVER
 * component.
 *
 * That is the whole of the difference, and it is why #188 could not simply
 * delete this in favour of `RovingRow`. The three tables that render these
 * rows — customers, invoices, payouts — are all server components,
 * and `onOpen` is an event handler. Measured, by handing `RovingRow` an
 * `onOpen` from `app/dashboard/invoices/page.tsx`: `next build` passes,
 * `tsc` passes, the request still answers 200, and every row silently
 * vanishes while the server log repeats
 *
 *     ⨯ Error: Event handlers cannot be passed to Client Component props.
 *
 * So the seam stays and the DUPLICATION goes: the `<tr>`, the
 * ref/tabIndex/handler wiring and the five-class focus ring were written out
 * twice, byte for byte, and now live once in `RovingRow`.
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
  id,
}: Props) {
  const router = useRouter();

  return (
    <RovingRow
      index={index}
      label={label}
      className={className}
      id={id}
      onOpen={() => router.push(href)}
    >
      {children}
    </RovingRow>
  );
}
