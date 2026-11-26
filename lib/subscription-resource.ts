import "server-only";

import { getLatestRecordedRead } from "@/lib/api-log-store";
import { isOffline } from "@/lib/env";
import { handleListSubscriptionTransactions } from "@/lib/emulator/handlers/subscriptions";
import { asObject } from "@/lib/emulator/wire";
import { parseWireMoney, type Money } from "@/lib/money";
import type { AnswerSource } from "@/lib/resource-json";
import { parseJson } from "@/lib/row-parse";

/**
 * A subscription's sales as the developer's app receives them, for the
 * subscription page (#1218): the sales `GET …/transactions` lists. The
 * subscription itself is lib/resource-json.ts's, shared with every object
 * page.
 *
 * Never calls PayPal to render. Offline the emulator's own handler answers
 * in-process, the same function the recording proxy reaches over HTTP, so
 * the page and the app read the same bytes. Pointed at PayPal's sandbox,
 * the page shows the newest answer the recording proxy stored for the same
 * call, labeled with when it was recorded, or says that none was recorded
 * and which call would record one.
 */

/** The read whose answer the Transactions section lists. */
export const SUBSCRIPTION_TRANSACTIONS_OPERATION =
  "GET /v1/billing/subscriptions/{id}/transactions";

/** One sale on the subscription, as `GET …/transactions` lists it. */
export interface SubscriptionTransactionRow {
  id: string;
  status: string;
  time: string;
  /** Null when the answer states no readable amount for that figure. */
  gross: Money | null;
  fee: Money | null;
  net: Money | null;
}

/** The subscription's transactions, and where the list came from. */
export interface SubscriptionTransactions {
  source: AnswerSource;
  rows: SubscriptionTransactionRow[];
}

/**
 * The window the offline Transactions section asks for: all of it. PayPal
 * requires both bounds, and a sale Advance to date… billed ahead of the real
 * calendar is dated in the future, so the end is the far end of RFC 3339.
 */
const WHOLE_HISTORY = new URLSearchParams({
  start_time: "1970-01-01T00:00:00Z",
  end_time: "9999-12-31T23:59:59Z",
});

/** The sales `GET …/transactions` lists, read out of its answer body. */
function transactionRows(body: unknown): SubscriptionTransactionRow[] {
  const transactions = asObject(body).transactions;
  if (!Array.isArray(transactions)) return [];
  return transactions.map((entry) => {
    const t = asObject(entry);
    const breakdown = asObject(t.amount_with_breakdown);
    return {
      id: typeof t.id === "string" ? t.id : "",
      status: typeof t.status === "string" ? t.status : "UNKNOWN",
      time: typeof t.time === "string" ? t.time : "",
      gross: parseWireMoney(asObject(breakdown.gross_amount)),
      fee: parseWireMoney(asObject(breakdown.fee_amount)),
      net: parseWireMoney(asObject(breakdown.net_amount)),
    };
  });
}

/** The subscription's sales for the Transactions section. */
export async function getSubscriptionTransactions(
  id: string,
): Promise<SubscriptionTransactions> {
  if (await isOffline()) {
    const answer = await handleListSubscriptionTransactions(id, WHOLE_HISTORY);
    if (answer.status !== 200) return { source: { kind: "none" }, rows: [] };
    return { source: { kind: "emulator" }, rows: transactionRows(answer.body) };
  }
  const recorded = await getLatestRecordedRead(
    id,
    "subscription",
    `/v1/billing/subscriptions/${id}/transactions`,
  );
  if (!recorded) return { source: { kind: "none" }, rows: [] };
  return {
    source: {
      kind: "recorded",
      logId: recorded.id,
      recordedAt: recorded.createdAt,
    },
    rows: transactionRows(parseJson<unknown>(recorded.responseBody, {})),
  };
}
