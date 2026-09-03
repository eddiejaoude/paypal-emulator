/**
 * Talking to the emulator from a spec.
 *
 * The emulator is bearer-authenticated like real PayPal, so every call but
 * the token exchange and the buyer-approval link needs an Authorization
 * header. `authed()` mints a token (once per request context) and hands back
 * the headers; the small helpers below wrap the three or four flows the suite
 * sets up over and over.
 */

import { expect, type APIRequestContext } from "@playwright/test";

/** The emulator's base path, relative to the Studio under test. */
export const MOCK = "/api/mock";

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

export interface OrderResponse {
  id: string;
  status: string;
  links?: Array<{ rel: string; href: string }>;
}

export async function createOrder(
  request: APIRequestContext,
  amount = "25.00",
  intent: "CAPTURE" | "AUTHORIZE" = "CAPTURE",
): Promise<OrderResponse> {
  const res = await request.post(`${MOCK}/v2/checkout/orders`, {
    headers: await authed(request),
    data: {
      intent,
      purchase_units: [{ amount: { currency_code: "USD", value: amount } }],
    },
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as OrderResponse;
}

/**
 * Simulate the buyer approving. The approve link is deliberately NOT
 * authenticated — at real PayPal the buyer, not the merchant, follows it.
 */
export async function approveOrder(
  request: APIRequestContext,
  id: string,
): Promise<void> {
  const res = await request.get(`${MOCK}/approve?token=${id}`);
  expect(res.status()).toBe(200);
}

/** Capture an approved order; the caller asserts the outcome. */
export async function capture(request: APIRequestContext, orderId: string) {
  return request.post(`${MOCK}/v2/checkout/orders/${orderId}/capture`, {
    headers: await authed(request),
  });
}

/** Create a subscription (APPROVAL_PENDING until the buyer approves). */
export async function createSubscription(
  request: APIRequestContext,
  planId = "P-7K23456789",
  email = "e2e-subscriber@test.example.com",
): Promise<{ id: string; status: string }> {
  const res = await request.post(`${MOCK}/v1/billing/subscriptions`, {
    headers: await authed(request),
    data: { plan_id: planId, subscriber: { email_address: email } },
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as { id: string; status: string };
}
