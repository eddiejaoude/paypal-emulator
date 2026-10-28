/**
 * Transaction Search v1 — the balances endpoint.
 * https://developer.paypal.com/docs/api/transaction-search/v1/#balances_get
 *
 * Only `GET /v1/reporting/balances` is emulated, and only because PayPal Emulator's
 * Overview shows it: the transaction SEARCH itself is not, because offline
 * there is no reporting pipeline behind it — PayPal Emulator's payments come from the
 * emulator's own Orders v2 captures, not from a report about them.
 *
 * The figures are DERIVED from the payments PayPal Emulator has stored, not invented:
 * a fixed "$1,234.56" would drift away from the dataset on screen the moment
 * anything was captured or refunded, and a balance that disagrees with the
 * transactions above it teaches the developer to distrust both. So this sums
 * the same per-currency aggregate the Overview's revenue cards use — gross
 * minus refunds minus PayPal's fees, i.e. what the merchant actually kept.
 *
 * What is deliberately NOT modelled: a withheld balance (PayPal's reserve),
 * which nothing in PayPal Emulator's data can imply, and which is reported as zero
 * rather than guessed at.
 */

import { getPaymentAggregates } from "@/lib/sync-store";
import { money, type EmulatorResponse } from "@/lib/emulator/wire";
import { nowIso } from "@/lib/now";

/**
 * The currency a PayPal Emulator with no payments at all reports a zero balance in.
 * An empty `balances` array is legal — PayPal's own list allows zero entries
 * — but it renders as "no balances", which reads like a broken call rather
 * than an account that has taken no money yet.
 */
const EMPTY_BALANCE_CURRENCY = "USD";

export async function handleGetBalances(
  query: URLSearchParams,
): Promise<EmulatorResponse> {
  const { revenue } = await getPaymentAggregates().catch(() => ({
    revenue: [],
  }));

  // PayPal's `currency_code` filter, applied the way PayPal applies it: it
  // narrows the list, and an account holding nothing in that currency gets an
  // empty list rather than a 404.
  const wanted = (query.get("currency_code") ?? "").trim().toUpperCase();
  const kept = wanted
    ? revenue.filter((entry) => entry.currency === wanted)
    : revenue;

  const balances =
    kept.length > 0
      ? kept
      : wanted
        ? []
        : [{ currency: EMPTY_BALANCE_CURRENCY, net: 0 }];

  const at = nowIso();
  return {
    status: 200,
    body: {
      balances: balances.map((entry, index) => ({
        currency: entry.currency,
        // PayPal marks exactly one currency primary. The aggregate is ordered
        // by gross, so the account's busiest currency is the one marked.
        primary: index === 0,
        total_balance: money(entry.net, entry.currency),
        // Nothing is held back offline, so available IS the total — stated
        // rather than omitted, because the card prints both.
        available_balance: money(entry.net, entry.currency),
        withheld_balance: money(0, entry.currency),
      })),
      // The emulator has no settlement lag to model: it is answering from the
      // rows it holds right now, and says so.
      as_of_time: at,
      last_refresh_time: at,
    },
  };
}
