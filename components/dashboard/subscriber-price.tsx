import { Explanation } from "@/components/ui/explanation";
import { MoneyCell } from "@/components/ui/money-cell";
import { fmtCurrency, UNKNOWN_PRICE_EXPLANATION } from "@/lib/format";
import type { Subscriber } from "@/types";

/**
 * How a subscriber's price shows, in one place: the amount, or the word
 * "Unknown" and the reason where nothing PayPal sent stated it (issue #881).
 * Every surface that prints a subscriber's price uses one of these, so two
 * screens cannot disagree about the same row and none prints 0.00 of a
 * currency nobody named.
 */

/** The price as a table cell (Subscriptions, a customer's subscriptions). */
export function SubscriberPriceCell({ price }: Pick<Subscriber, "price">) {
  return (
    <MoneyCell>
      {price ? (
        fmtCurrency(price.amount, price.currency)
      ) : (
        <Explanation
          align="end"
          explanation={UNKNOWN_PRICE_EXPLANATION}
          className="font-sans font-normal text-zinc-400"
        >
          Unknown
        </Explanation>
      )}
    </MoneyCell>
  );
}

/** The price as an approval card's headline figure, per billing period. */
export function SubscriberPriceHeadline({ price }: Pick<Subscriber, "price">) {
  if (!price) {
    return (
      <>
        <p className="mt-2 text-3xl font-semibold text-zinc-50">
          Price unknown
        </p>
        <p className="mt-1 text-xs text-zinc-400">
          {UNKNOWN_PRICE_EXPLANATION}
        </p>
      </>
    );
  }
  return (
    <p className="mt-2 font-mono text-3xl font-semibold text-zinc-50">
      {fmtCurrency(price.amount, price.currency)}
      <span className="text-base text-zinc-400">/period</span>
    </p>
  );
}
