import "server-only";

import { getLatestRecordedRead } from "@/lib/api-log-store";
import {
  getApiBase,
  getMockPublicUrl,
  getProxyBaseUrl,
  isOffline,
} from "@/lib/env";
import { handleGetInvoice } from "@/lib/emulator/handlers/invoicing";
import { handleGetOrder } from "@/lib/emulator/handlers/orders";
import {
  handleGetAuthorization,
  handleGetCapture,
  handleGetRefund,
} from "@/lib/emulator/handlers/payments";
import { handleGetPayout } from "@/lib/emulator/handlers/payouts";
import { handleGetSubscription } from "@/lib/emulator/handlers/subscriptions";
import type { EmulatorResponse } from "@/lib/emulator/wire";
import { prettyJson } from "@/lib/pretty-json";
import { rebaseLinks, SANDBOX_LINK_ORIGINS } from "@/lib/proxy-links";
import type { ResourceKind } from "@/lib/request-correlation";

/**
 * A resource as the developer's app receives it, for every object page's
 * Resource JSON tab: the subscription page (#1218), then the payment,
 * invoice and payout pages (#1223).
 *
 * Never calls PayPal to render. Offline the emulator's own GET handler
 * answers in-process, the same function the recording proxy reaches over
 * HTTP, so the page and the app read the same bytes. Pointed at PayPal's
 * sandbox, the page shows the newest answer the recording proxy stored for
 * the same call from the developer's app, labeled with when it was
 * recorded, or says that none was recorded and which call would record one.
 */

/**
 * Where an answer on an object page came from: the emulator's handler, run
 * now, or a call the recording proxy stored earlier (with its row id, for a
 * link to it, and when it was made). `none` when neither has one.
 */
export type AnswerSource =
  | { kind: "emulator" }
  | { kind: "recorded"; logId: string; recordedAt: string }
  | { kind: "none" };

/** A resource's JSON as the app receives it, and where it came from. */
export interface ResourceJson {
  source: AnswerSource;
  /** Pretty-printed, links on the proxy's base; null when `source` is none. */
  text: string | null;
}

/** The one read that returns a kind of resource. */
export interface ResourceRead {
  /**
   * The call, as PayPal's reference writes it and as the API Explorer's
   * catalog keys it (lib/explorer/catalog/index.json), so the same string
   * heads the JSON panel and opens the Explorer on the operation.
   */
  operation: string;
  /** The kind the request log links this read's id under. */
  kind: ResourceKind;
  /** What the resource is called in copy: "order", "capture". */
  noun: string;
  /** The path the read addresses for one id, as the proxy records it. */
  path: (id: string) => string;
  /** The emulator's handler for the read. */
  answer: (id: string) => Promise<EmulatorResponse>;
}

/**
 * Every read an object page shows the answer of.
 * https://developer.paypal.com/docs/api/orders/v2/#orders_get
 * https://developer.paypal.com/docs/api/payments/v2/#captures_get
 * https://developer.paypal.com/docs/api/payments/v2/#authorizations_get
 * https://developer.paypal.com/docs/api/payments/v2/#refunds_get
 * https://developer.paypal.com/docs/api/invoicing/v2/#invoices_get
 * https://developer.paypal.com/docs/api/payments.payouts-batch/v1/#payouts_get
 * https://developer.paypal.com/docs/api/subscriptions/v1/#subscriptions_get
 */
export const RESOURCE_READS = {
  order: {
    operation: "GET /v2/checkout/orders/{id}",
    kind: "order",
    noun: "order",
    path: (id) => `/v2/checkout/orders/${encodeURIComponent(id)}`,
    answer: handleGetOrder,
  },
  capture: {
    operation: "GET /v2/payments/captures/{capture_id}",
    kind: "capture",
    noun: "capture",
    path: (id) => `/v2/payments/captures/${encodeURIComponent(id)}`,
    answer: handleGetCapture,
  },
  authorization: {
    operation: "GET /v2/payments/authorizations/{authorization_id}",
    kind: "authorization",
    noun: "authorization",
    path: (id) => `/v2/payments/authorizations/${encodeURIComponent(id)}`,
    answer: handleGetAuthorization,
  },
  refund: {
    operation: "GET /v2/payments/refunds/{refund_id}",
    kind: "refund",
    noun: "refund",
    path: (id) => `/v2/payments/refunds/${encodeURIComponent(id)}`,
    answer: handleGetRefund,
  },
  invoice: {
    operation: "GET /v2/invoicing/invoices/{invoice_id}",
    kind: "invoice",
    noun: "invoice",
    path: (id) => `/v2/invoicing/invoices/${encodeURIComponent(id)}`,
    answer: handleGetInvoice,
  },
  payout: {
    operation: "GET /v1/payments/payouts/{id}",
    kind: "payout",
    noun: "payout batch",
    path: (id) => `/v1/payments/payouts/${encodeURIComponent(id)}`,
    answer: handleGetPayout,
  },
  subscription: {
    operation: "GET /v1/billing/subscriptions/{id}",
    kind: "subscription",
    noun: "subscription",
    path: (id) => `/v1/billing/subscriptions/${encodeURIComponent(id)}`,
    answer: handleGetSubscription,
  },
} as const satisfies Record<string, ResourceRead>;

export type ResourceReadName = keyof typeof RESOURCE_READS;

/**
 * The read for a Transaction Search row, from the row's
 * `transaction_event_code`: PayPal's own classification of what the row
 * records, whose `transaction_id` is then that resource's id. T11xx are
 * reversals, and of those only T1107 is a refund the Payments API can read;
 * T13xx are authorizations (T1300 authorization, T1301 reauthorization,
 * T1302 void); everything else a checkout produces is a capture.
 * https://developer.paypal.com/docs/transaction-search/transaction-event-codes/
 */
export function transactionRead(eventCode: string | undefined): ResourceRead {
  if (eventCode === "T1107") return RESOURCE_READS.refund;
  if (eventCode?.startsWith("T13")) return RESOURCE_READS.authorization;
  return RESOURCE_READS.capture;
}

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

/** A resource's JSON for its object page's Resource JSON tab. */
export async function getResourceJson(
  read: ResourceRead,
  id: string,
): Promise<ResourceJson> {
  if (await isOffline()) {
    const answer = await read.answer(id);
    // A record the emulator does not hold answers 404, and a 404 body is an
    // error object, not the resource.
    if (answer.status !== 200) return { source: { kind: "none" }, text: null };
    return {
      source: { kind: "emulator" },
      text: await asProxyAnswers(answer.body),
    };
  }
  const recorded = await getLatestRecordedRead(id, read.kind, read.path(id));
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
