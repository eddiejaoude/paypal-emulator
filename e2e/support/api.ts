/**
 * Talking to the emulator from a spec.
 *
 * The emulator is bearer-authenticated like real PayPal, so every call but
 * the token exchange and the buyer-approval link needs an Authorization
 * header. `authed()` mints a token (once per request context) and hands back
 * the headers; the small helpers below wrap the three or four flows the suite
 * sets up over and over.
 *
 * Every helper takes an options object rather than positional arguments: the
 * flows differ by one field at a time (amount, intent, plan, base path), and
 * a spec reading `createOrder(request, { intent: "AUTHORIZE" })` needs no
 * lookup to know what the second argument means.
 */

import {
  expect,
  type APIRequestContext,
  type APIResponse,
} from "@playwright/test";
import { SAMPLE_PLANS } from "@/lib/sample-ids";

/** The emulator's base path, relative to the PayPal Emulator under test. */
export const MOCK = "/api/mock";

/**
 * The recording proxy's base path. Same PayPal surface, but forwarded to the
 * current target and logged on the API Requests page — pass it as `base` to
 * exercise a flow through the proxy instead of straight at the emulator.
 */
export const PROXY = "/api/paypal";

/** Offline the pair is not checked — only that the exchange happened. */
const BASIC_AUTH = Buffer.from("e2e-client:e2e-secret").toString("base64");

/**
 * One token per request context: Playwright hands each worker its own, and a
 * spec that mints a token per call would spend most of its time on OAuth.
 */
const tokens = new WeakMap<APIRequestContext, Promise<string>>();

/** Exchange credentials for a bearer token, exactly as an SDK would. */
export async function mintToken(
  request: APIRequestContext,
  options: { expiresIn?: number } = {},
): Promise<string> {
  // A caller asking for a specific lifetime wants THAT token, not the cache.
  if (options.expiresIn === undefined) {
    const cached = tokens.get(request);
    if (cached) return cached;
  }

  const pending = (async () => {
    const res = await request.post(`${MOCK}/v1/oauth2/token`, {
      headers: { Authorization: `Basic ${BASIC_AUTH}` },
      form: {
        grant_type: "client_credentials",
        ...(options.expiresIn === undefined
          ? {}
          : { expires_in: String(options.expiresIn) }),
      },
    });
    expect(res.status()).toBe(200);
    const minted = (await res.json()) as { access_token: string };
    return minted.access_token;
  })();

  if (options.expiresIn === undefined) tokens.set(request, pending);
  return pending;
}

/** Authorization header for every other emulator call. */
export async function authed(
  request: APIRequestContext,
): Promise<Record<string, string>> {
  return { Authorization: `Bearer ${await mintToken(request)}` };
}

/**
 * What the emulator answers a create with — orders and subscriptions share
 * the id / status / links triple, and both approve through the same link.
 */
export interface CreatedResource {
  id: string;
  status: string;
  links?: Array<{ rel: string; href: string }>;
}

export interface CreateOrderOptions {
  /** Purchase-unit amount; magic cents (`.19`, `.79`, …) drive simulation. */
  amount?: string;
  /** ISO 4217 code of the purchase unit; USD unless a spec needs another. */
  currency?: string;
  intent?: "CAPTURE" | "AUTHORIZE";
  /** `application_context` (return_url / cancel_url) for buyer-facing flows. */
  applicationContext?: Record<string, string>;
  /** Base path to create through: the emulator (default) or `PROXY`. */
  base?: string;
}

export async function createOrder(
  request: APIRequestContext,
  options: CreateOrderOptions = {},
): Promise<CreatedResource> {
  const {
    amount = "25.00",
    currency = "USD",
    intent = "CAPTURE",
    applicationContext,
    base = MOCK,
  } = options;
  const res = await request.post(`${base}/v2/checkout/orders`, {
    headers: await authed(request),
    data: {
      intent,
      purchase_units: [{ amount: { currency_code: currency, value: amount } }],
      ...(applicationContext && { application_context: applicationContext }),
    },
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as CreatedResource;
}

/**
 * Simulate the buyer approving. The approve link is deliberately NOT
 * authenticated — at real PayPal the buyer, not the merchant, follows it.
 * Subscriptions consent through the same endpoint.
 */
export async function approveOrder(
  request: APIRequestContext,
  id: string,
): Promise<void> {
  const res = await request.get(`${MOCK}/approve?token=${id}`);
  expect(res.status()).toBe(200);
}

/**
 * PayPal's negative-testing header, as its own docs write it.
 * https://developer.paypal.com/tools/sandbox/negative-testing/request-headers/
 */
export function mockResponse(code: string): Record<string, string> {
  return {
    "PayPal-Mock-Response": JSON.stringify({ mock_application_codes: code }),
  };
}

/** Capture an approved order; the caller asserts the outcome. */
export async function capture(
  request: APIRequestContext,
  orderId: string,
  options: { requestId?: string; mockCode?: string } = {},
): Promise<APIResponse> {
  return request.post(`${MOCK}/v2/checkout/orders/${orderId}/capture`, {
    headers: {
      ...(await authed(request)),
      ...(options.requestId && { "PayPal-Request-Id": options.requestId }),
      ...(options.mockCode ? mockResponse(options.mockCode) : {}),
    },
  });
}

/** Create AND buyer-approve an order; returns its id. */
export async function approvedOrder(
  request: APIRequestContext,
  options: CreateOrderOptions = {},
): Promise<string> {
  const { id } = await createOrder(request, options);
  await approveOrder(request, id);
  return id;
}

/** Create, approve, and capture an order; returns its id. */
export async function capturedOrder(
  request: APIRequestContext,
  options: CreateOrderOptions = {},
): Promise<string> {
  const id = await approvedOrder(request, options);
  const captured = await capture(request, id);
  expect(captured.status()).toBe(201);
  return id;
}

/**
 * A captured order that disputes itself: the emulator's .79 amounts do. The
 * dispute is opened asynchronously, so the list is polled until it carries
 * one naming this capture.
 */
export async function disputedCapture(
  request: APIRequestContext,
  options: { amount: string },
): Promise<{ orderId: string; captureId: string; disputeId: string }> {
  const orderId = await capturedOrder(request, { amount: options.amount });
  const captureId = orderId.replace(/^ORD-/, "CAP-");

  let disputeId = "";
  await expect(async () => {
    const list = await request.get(`${MOCK}/v1/customer/disputes`, {
      headers: await authed(request),
    });
    const { items } = (await list.json()) as {
      items: Array<{
        dispute_id: string;
        disputed_transactions: Array<{ seller_transaction_id: string }>;
      }>;
    };
    const found = items.find((d) =>
      d.disputed_transactions.some(
        (t) => t.seller_transaction_id === captureId,
      ),
    );
    expect(found).toBeTruthy();
    disputeId = found?.dispute_id ?? "";
  }).toPass({ timeout: 5_000 });

  return { orderId, captureId, disputeId };
}

export interface CreateSubscriptionOptions {
  planId?: string;
  email?: string;
  /** ISO start time; a future one lands APPROVED instead of ACTIVE. */
  startTime?: string;
  /** `application_context` (return_url / cancel_url) for the buyer's return. */
  applicationContext?: Record<string, string>;
  /**
   * Base path to create through: the emulator (default) or `PROXY`. The
   * emulator route records nothing by design, so a spec that needs the
   * create on the API Requests log, and therefore inside a journey, has to
   * send it through the proxy (e2e/journey-inspect.spec.ts).
   */
  base?: string;
}

/** Create a subscription (APPROVAL_PENDING until the buyer approves). */
export async function createSubscription(
  request: APIRequestContext,
  options: CreateSubscriptionOptions = {},
): Promise<CreatedResource> {
  const {
    planId = SAMPLE_PLANS.proMonthly,
    email = "e2e-subscriber@test.example.com",
    startTime,
    applicationContext,
    base = MOCK,
  } = options;
  const res = await request.post(`${base}/v1/billing/subscriptions`, {
    headers: await authed(request),
    data: {
      plan_id: planId,
      subscriber: { email_address: email },
      ...(startTime && { start_time: startTime }),
      ...(applicationContext && { application_context: applicationContext }),
    },
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as CreatedResource;
}

/**
 * Create AND buyer-approve a subscription, returning its id. Create always
 * answers APPROVAL_PENDING — asserted here, because the emulator used to
 * activate straight from create — and approval then activates it (or leaves
 * it APPROVED when `startTime` is in the future, exactly like real PayPal).
 */
export async function approvedSubscription(
  request: APIRequestContext,
  options: CreateSubscriptionOptions = {},
): Promise<string> {
  const created = await createSubscription(request, options);
  expect(created.status).toBe("APPROVAL_PENDING");
  await approveOrder(request, created.id);
  return created.id;
}
