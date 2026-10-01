"use client";

import { cn } from "@/lib/cn";

/**
 * The buttons of a table row that opens something when it is pressed: the
 * Payments row toggles its timeline (components/dashboard/payments-client.tsx),
 * and the Invoices and Payouts rows open the record
 * (app/dashboard/invoices/page.tsx, app/dashboard/payouts/page.tsx).
 *
 * A press here stops at the cell. Without that, a button ran its action and
 * the click then bubbled to the row, which opened as well: on the Invoices
 * table that navigated away from the table, two things for one press (#346).
 * Enter or Space on a button dispatches a click, so this one guard covers the
 * keyboard half as well: the row opens itself only for keys it received
 * directly (components/ui/roving-rows.tsx).
 *
 * Every action cell inside a pressable row renders this, so a new cell gets
 * the guard by using the component rather than by copying it from a sibling.
 * `onClick` is not a prop for that reason: a caller cannot replace the guard.
 * Everything else a `<span>` takes passes through, and `className` is merged
 * with `cn`, which is how PaymentActions adds its group role and focus ring.
 *
 * Only for a row that opens something. The payout ITEM rows open nothing
 * (app/dashboard/payouts/[id]/page.tsx), so PayoutItemActions renders a
 * plain span; give those rows a press and that cell renders this instead.
 */
export function RowActionCell({
  className,
  ...rest
}: Omit<React.ComponentProps<"span">, "onClick">) {
  return (
    <span
      {...rest}
      className={cn("inline-flex flex-wrap items-center gap-1.5", className)}
      onClick={(e) => e.stopPropagation()}
    />
  );
}
