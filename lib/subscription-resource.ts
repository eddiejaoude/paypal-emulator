import "server-only";

import { getLatestRecordedRead } from "@/lib/api-log-store";
import {
  getApiBase,
  getMockPublicUrl,
  getProxyBaseUrl,
  isOffline,
} from "@/lib/env";
import {
  handleGetSubscription,
  handleListSubscriptionTransactions,
} from "@/lib/emulator/handlers/subscriptions";
import { asObject } from "@/lib/emulator/wire";
import { parseWireMoney, type Money } from "@/lib/money";
import { prettyJson } from "@/lib/pretty-json";
import { rebaseLinks, SANDBOX_LINK_ORIGINS } from "@/lib/proxy-links";
import { parseJson } from "@/lib/row-parse";

/**
 * A subscription as the developer's app receives it, for the subscription
 * page (#1218): the body `GET /v1/billing/subscriptions/{id}` answers, and
 * the sales `GET …/transactions` lists.
 *
 * Neither ever calls PayPal to render. Offline the emulator's own handlers
 * answer in-process, the same functions the recording proxy reaches over
 * HTTP, so the page and the app read the same bytes. Pointed at PayPal's
 * sandbox, the page shows the newest answer the recording proxy stored for
 * the same call, labeled with when it was recorded, or says that none was
 * recorded and which call would record one.
 */

/** The read whose answer the Resource JSON tab shows. */
export const SUBSCRIPTION_READ_OPERATION = "GET /v1/billing/subscriptions/{id}";

/** The read whose answer the Transactions section lists. */
export const SUBSCRIPTION_TRANSACTIONS_OPERATION =
  "GET /v1/billing/subscriptions/{id}/transactions";

/**
 * Where an answer on the page came from: the emulator's handler, run now, or
 * a call the recording proxy stored earlier (with its row id, for a link to
 * it, and when it was made). `none` when neither has one.
 */
export type AnswerSource =
  | { kind: "emulator" }
  | { kind: "recorded"; logId: string; recordedAt: string }
  | { kind: "none" };

/** The subscription's JSON as the app receives it, and where it came from. */
export interface SubscriptionResourceJson {
  source: AnswerSource;
  /** Pretty-printed, links on the proxy's base; null when `source` is none. */
  text: string | null;
}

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

/**
 * An emulator answer's bytes as the recording proxy hands them to the app:
 * its API links moved onto the proxy's base (lib/proxy-links.ts, #1133), the
 * same rewrite and the same bases app/api/paypal/[...path]/route.ts applies.
 */
async function asProxyAnswers(body: unknown): Promise<string> {
  return rebaseLinks(
    JSON.stringify(body, null, 2),
    [getMockPublicUrl(), await getApiBase(), ...SANDBOX_LINK_ORIGINS],
    getProxyBaseUrl(),
  );
}

/** The subscription's JSON for the Resource JSON tab. */
export async function getSubscriptionResourceJson(
  id: string,
): Promise<SubscriptionResourceJson> {
  if (await isOffline()) {
    const answer = await handleGetSubscription(id);
    // A sample the emulator has not stored yet answers 404, and a 404 body
    // is an error object, not the subscription.
    if (answer.status !== 200) return { source: { kind: "none" }, text: null };
    return {
      source: { kind: "emulator" },
      text: await asProxyAnswers(answer.body),
    };
  }
  const recorded = await getLatestRecordedRead(
    id,
    "subscription",
    `/v1/billing/subscriptions/${id}`,
  );
  if (!recorded) return { source: { kind: "none" }, text: null };
  return {
    source: {
      kind: "recorded",
      logId: recorded.id,
      recordedAt: recorded.createdAt,
    },
    text: prettyJson(recorded.responseBody),
  };
}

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
