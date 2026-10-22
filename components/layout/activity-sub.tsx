import { fmtCurrency } from "@/lib/format";
import type { ActivityItem } from "@/types";

/**
 * An activity row's detail line, shared by the rail's feed and the
 * Overview's Activity panel so the two cannot word a row differently.
 *
 * A payment's line is its customer and its amount (#987). The customer is
 * the label every payments surface shares (customerLabelFor, #1003): the
 * payer's name, else their email, else "unknown". In a narrow row the
 * customer truncates and the amount never does: a cut amount
 * ("priya.sharma@email.com · $299.…") hides the one figure the line is
 * there to show. The two parts are separate spans in one paragraph, and the
 * separator travels in the amount's span with its spaces kept, so the text a
 * screen reader gets is the single line "priya.sharma@email.com · $299.00".
 */
export function ActivitySub({
  item,
  className,
}: {
  item: Pick<ActivityItem, "sub" | "amount">;
  /** Typography and spacing; truncation is this component's job. */
  className: string;
}) {
  if (!item.amount) {
    return <p className={`truncate ${className}`}>{item.sub}</p>;
  }
  return (
    <p className={`flex min-w-0 ${className}`}>
      <span className="min-w-0 truncate">{item.sub}</span>
      <span data-testid="activity-amount" className="shrink-0 whitespace-pre">
        {` · ${fmtCurrency(item.amount.amount, item.amount.currency)}`}
      </span>
    </p>
  );
}
