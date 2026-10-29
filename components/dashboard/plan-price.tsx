import { Explanation } from "@/components/ui/explanation";
import { fmtCurrency, NO_FIXED_PRICE_EXPLANATION } from "@/lib/format";
import type { BillingPlan } from "@/types";

/**
 * A plan's price: the fixed price, or the words "No fixed price" and the
 * reason where the plan states none (a tiered or volume plan, issue #890).
 * Never 0.00 of a currency PayPal did not name. Used by the Subscriptions
 * page's plan cards and the Catalog page's live plans, so the two cannot
 * disagree about the same plan. `className` sizes and colors either one, so
 * an inactive card can mute it; `align` places the explanation panel.
 */
export function PlanPrice({
  price,
  className,
  align = "start",
}: Pick<BillingPlan, "price"> & {
  className: string;
  align?: "start" | "end";
}) {
  if (!price) {
    return (
      <Explanation
        align={align}
        explanation={NO_FIXED_PRICE_EXPLANATION}
        className={className}
      >
        No fixed price
      </Explanation>
    );
  }
  return (
    <span className={`font-mono ${className}`}>
      {fmtCurrency(price.amount, price.currency)}
    </span>
  );
}
