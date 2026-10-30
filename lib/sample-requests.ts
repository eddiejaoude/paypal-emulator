import "server-only";

import type { ApiLogEntry } from "@/lib/api-log-store";
import {
  MOCK_REQUEST_ID_PREFIX,
  SAMPLE_CAPTURES,
  SAMPLE_EMAILS,
  SAMPLE_ORDERS,
  SAMPLE_PLANS,
  SAMPLE_RETRY_REQUEST_ID,
  SAMPLE_STALE_SUBSCRIPTION_ID,
  SAMPLE_SUBSCRIBERS,
  SAMPLE_WEBHOOK_ENDPOINTS,
} from "@/lib/sample-ids";

/**
 * Sample recorded API requests, seeded by loadMockData() so the API Requests
 * page demonstrates itself — statuses, durations, redacted credentials,
 * debug ids, and the inline error explainer — before the developer has
 * pointed their own app at the proxy.
 *
 * The rows tell one coherent session that matches the rest of the sample
 * dataset: authenticate, hit a rate limit creating the sample captured order
 * and retry with the SAME PayPal-Request-Id, capture too early (422
 * ORDER_NOT_APPROVED), capture after approval (the capture the seeded event
 * feed shows), create the sample subscription, plus a stale-id 404. Ids use
 * the MOCK_REQUEST_ID_PREFIX so the first real sync can sweep samples while
 * keeping requests the developer's own app genuinely made against the
 * emulator.
 */

const minutesAgo = (m: number) =>
  new Date(Date.now() - m * 60_000).toISOString();

const AUTH_BEARER = { authorization: "Bearer ••••••••" };
const JSON_POST = {
  ...AUTH_BEARER,
  "content-type": "application/json",
};
/**
 * What the emulator answers each of these with, as the proxy records it
 * (RECORDED_RESPONSE_HEADERS, #1220): JSON, with the Paypal-Debug-Id header
 * every emulator answer carries (#852). On an error the header is the
 * body's `debug_id`; on a success it is the row's own id, which is where the
 * proxy reads the row's `debugId` from.
 */
function jsonAnswer(debugId: string): Record<string, string> {
  return { "content-type": "application/json", "paypal-debug-id": debugId };
}

export function buildSampleApiLogs(): ApiLogEntry[] {
  return [
    {
      id: `${MOCK_REQUEST_ID_PREFIX}001`,
      method: "POST",
      path: "/v1/oauth2/token",
      status: 200,
      durationMs: 41,
      target: "emulator",
      debugId: "mock-SAMPLE0200T",
      requestHeaders: {
        authorization: "Basic ••••••••",
        "content-type": "application/x-www-form-urlencoded",
      },
      responseHeaders: jsonAnswer("mock-SAMPLE0200T"),
      requestBody: "grant_type=client_credentials",
      responseBody: JSON.stringify({
        access_token: "MOCK-ACCESS-TOKEN",
        token_type: "Bearer",
        expires_in: 32400,
      }),
      createdAt: minutesAgo(47),
    },
    {
      id: `${MOCK_REQUEST_ID_PREFIX}002`,
      method: "POST",
      path: "/v2/checkout/orders",
      status: 429,
      durationMs: 11,
      target: "emulator",
      debugId: "mock-SAMPLE0429",
      requestId: SAMPLE_RETRY_REQUEST_ID,
      requestHeaders: {
        ...JSON_POST,
        "paypal-request-id": SAMPLE_RETRY_REQUEST_ID,
      },
      // The wait a rate-limited caller is told to honour, as the emulator's
      // own 429 sends it (lib/emulator/wire.ts).
      responseHeaders: { ...jsonAnswer("mock-SAMPLE0429"), "retry-after": "1" },
      requestBody: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "149.99" } }],
      }),
      responseBody: JSON.stringify({
        name: "RATE_LIMIT_REACHED",
        message: "Too many requests. Blocked due to rate limiting.",
        debug_id: "mock-SAMPLE0429",
      }),
      createdAt: minutesAgo(46),
    },
    {
      id: `${MOCK_REQUEST_ID_PREFIX}003`,
      method: "POST",
      path: "/v2/checkout/orders",
      status: 201,
      durationMs: 58,
      target: "emulator",
      debugId: "mock-SAMPLE0201O",
      // Same request id as the 429 above — the retry pattern the docs teach,
      // and the pair the request-id lookup is for.
      requestId: SAMPLE_RETRY_REQUEST_ID,
      requestHeaders: {
        ...JSON_POST,
        "paypal-request-id": SAMPLE_RETRY_REQUEST_ID,
      },
      responseHeaders: jsonAnswer("mock-SAMPLE0201O"),
      requestBody: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "149.99" } }],
      }),
      responseBody: JSON.stringify({
        id: SAMPLE_ORDERS.chenCaptured,
        status: "PENDING",
        links: [
          {
            rel: "approve",
            href: `http://localhost:2999/api/mock/approve?token=${SAMPLE_ORDERS.chenCaptured}`,
            method: "GET",
          },
        ],
      }),
      createdAt: minutesAgo(45),
    },
    {
      id: `${MOCK_REQUEST_ID_PREFIX}004`,
      method: "POST",
      path: `/v2/checkout/orders/${SAMPLE_ORDERS.chenCaptured}/capture`,
      status: 422,
      durationMs: 9,
      target: "emulator",
      debugId: "mock-SAMPLE0422",
      requestHeaders: JSON_POST,
      responseHeaders: jsonAnswer("mock-SAMPLE0422"),
      requestBody: "",
      responseBody: JSON.stringify({
        name: "UNPROCESSABLE_ENTITY",
        details: [
          {
            issue: "ORDER_NOT_APPROVED",
            description: `Order ${SAMPLE_ORDERS.chenCaptured} has not been approved by the buyer. Open the order's approve link (GET /approve?token=${SAMPLE_ORDERS.chenCaptured}) first. Offline, visiting it approves instantly.`,
          },
        ],
        message:
          "The requested action could not be performed, semantically incorrect, or failed business validation.",
        debug_id: "mock-SAMPLE0422",
      }),
      createdAt: minutesAgo(44),
    },
    {
      id: `${MOCK_REQUEST_ID_PREFIX}005`,
      method: "POST",
      path: `/v2/checkout/orders/${SAMPLE_ORDERS.chenCaptured}/capture`,
      status: 201,
      durationMs: 64,
      target: "emulator",
      debugId: "mock-SAMPLE0201C",
      requestHeaders: JSON_POST,
      responseHeaders: jsonAnswer("mock-SAMPLE0201C"),
      requestBody: "",
      responseBody: JSON.stringify({
        id: SAMPLE_ORDERS.chenCaptured,
        status: "COMPLETED",
        purchase_units: [
          {
            payments: {
              captures: [
                {
                  id: SAMPLE_CAPTURES.chenCaptured,
                  status: "COMPLETED",
                  amount: { currency_code: "USD", value: "149.99" },
                },
              ],
            },
          },
        ],
      }),
      createdAt: minutesAgo(42),
    },
    // Sarah Chen's subscription being created, so the sample subscriber's
    // own page has the call that made it to show (#1218). Its answer is the
    // create 201 PayPal sends: APPROVAL_PENDING, with the buyer's approve
    // link, and the subscription id the call is correlated by.
    {
      id: `${MOCK_REQUEST_ID_PREFIX}008`,
      method: "POST",
      path: "/v1/billing/subscriptions",
      status: 201,
      durationMs: 52,
      target: "emulator",
      debugId: "mock-SAMPLE0201S",
      requestHeaders: JSON_POST,
      responseHeaders: jsonAnswer("mock-SAMPLE0201S"),
      requestBody: JSON.stringify({
        plan_id: SAMPLE_PLANS.proMonthly,
        subscriber: { email_address: SAMPLE_EMAILS.chen },
      }),
      responseBody: JSON.stringify({
        id: SAMPLE_SUBSCRIBERS.chen,
        plan_id: SAMPLE_PLANS.proMonthly,
        status: "APPROVAL_PENDING",
        links: [
          {
            href: `http://localhost:2999/api/paypal/v1/billing/subscriptions/${SAMPLE_SUBSCRIBERS.chen}`,
            rel: "self",
            method: "GET",
          },
          {
            href: `http://localhost:2999/api/mock/approve?token=${SAMPLE_SUBSCRIBERS.chen}`,
            rel: "approve",
            method: "GET",
          },
        ],
      }),
      createdAt: minutesAgo(38),
    },
    {
      id: `${MOCK_REQUEST_ID_PREFIX}006`,
      method: "GET",
      path: `/v1/billing/subscriptions/${SAMPLE_STALE_SUBSCRIPTION_ID}`,
      status: 404,
      durationMs: 8,
      target: "emulator",
      debugId: "mock-SAMPLE0404",
      requestHeaders: AUTH_BEARER,
      responseHeaders: jsonAnswer("mock-SAMPLE0404"),
      requestBody: "",
      responseBody: JSON.stringify({
        name: "RESOURCE_NOT_FOUND",
        message: `Subscription ${SAMPLE_STALE_SUBSCRIPTION_ID} not found`,
        debug_id: "mock-SAMPLE0404",
      }),
      createdAt: minutesAgo(30),
    },
    {
      id: `${MOCK_REQUEST_ID_PREFIX}007`,
      method: "GET",
      path: "/v1/notifications/webhooks",
      status: 200,
      durationMs: 22,
      target: "emulator",
      debugId: "mock-SAMPLE0200W",
      requestHeaders: AUTH_BEARER,
      responseHeaders: jsonAnswer("mock-SAMPLE0200W"),
      requestBody: "",
      responseBody: JSON.stringify({
        webhooks: [
          {
            id: SAMPLE_WEBHOOK_ENDPOINTS.app,
            url: "https://yourapp.com/api/webhooks/paypal",
          },
        ],
      }),
      createdAt: minutesAgo(12),
    },
  ];
}
