import "server-only";

/**
 * The token inspector's READ side: the exchanges the recording proxy stored,
 * pulled out of the api_logs table.
 *
 * Server-only because it reaches the database. The shape those rows are
 * presented in — and the two formatters the Settings card renders them with —
 * live in lib/token-exchange.ts, which the client component imports: the
 * expiry countdown ticks in the browser, so its formatter cannot sit behind
 * `server-only`.
 */

import { getTokenExchangeLogs } from "@/lib/api-log-store";
import {
  parseTokenExchange,
  TOKEN_EXCHANGE_LIMIT,
  type TokenExchange,
} from "@/lib/token-exchange";

/**
 * The most recent token exchanges the proxy recorded, newest first. Reads
 * more rows than it returns: a body that will not parse is dropped, and the
 * card should still fill up when one of the last few is unreadable.
 */
export async function recentTokenExchanges(
  limit = TOKEN_EXCHANGE_LIMIT,
): Promise<TokenExchange[]> {
  const rows = await getTokenExchangeLogs(limit * 2);
  const parsed: TokenExchange[] = [];
  for (const row of rows) {
    const exchange = parseTokenExchange(row);
    if (exchange) parsed.push(exchange);
    if (parsed.length === limit) break;
  }
  return parsed;
}
