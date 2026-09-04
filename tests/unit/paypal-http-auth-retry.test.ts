/**
 * The PayPal HTTP client's two "don't make it worse" behaviours.
 *
 * Re-authentication: a cached access token lives 9 hours, so a secret rotated
 * (or an app revoked) mid-session means every later call carries a token
 * PayPal has stopped honouring. One 401 must invalidate the cache and replay
 * the request with a fresh token — exactly once, never in a loop, and never
 * for the token exchange itself.
 *
 * Retry-After: PayPal's rate-limit answer names how long to wait. Studio's
 * own retry budget may not shorten it — a 30s instruction retried after 5s
 * spends the quota again and is refused. When the instruction doesn't fit the
 * budget the 429 is surfaced, carrying retryAfterMs for callers that keep
 * their own clock (lib/poller.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { at } from "../support/at";

const env = vi.hoisted(() => ({
  API_BASE: "https://api-m.sandbox.paypal.com",
}));

vi.mock("@/lib/env", () => ({
  getApiBase: async () => env.API_BASE,
  assertLiveMutationAllowed: async () => undefined,
  isOffline: async () => false,
  getApprovalReturnUrls: () => ({
    returnUrl: "http://localhost:2999/approve",
    cancelUrl: "http://localhost:2999/approve?cancelled=1",
  }),
}));

import { PayPalApiError, paypalRequest } from "@/lib/paypal-http";
import { clearPayPalToken, getPayPalToken } from "@/lib/paypal-api";

interface RecordedCall {
  path: string;
  method: string;
  authorization: string | undefined;
  requestId: string | undefined;
}

function json(
  status: number,
  body: unknown,
  headers: HeadersInit = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/**
 * Stand in for the network. `reply` sees each request in the order Studio
 * made it; the returned array is the transcript to assert on.
 */
function stubFetch(reply: (call: RecordedCall) => Response): RecordedCall[] {
  const calls: RecordedCall[] = [];
  vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit = {}) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const call: RecordedCall = {
      path: String(url).slice(env.API_BASE.length),
      method: init.method ?? "GET",
      authorization: headers.Authorization,
      requestId: headers["PayPal-Request-Id"],
    };
    calls.push(call);
    return reply(call);
  });
  return calls;
}

/** A token endpoint that mints a new token on every exchange. */
function tokenReply(calls: RecordedCall[]): Response {
  const issued = calls.filter((c) => c.path === "/v1/oauth2/token").length;
  return json(200, { access_token: `TOKEN-${issued}`, expires_in: 32_400 });
}

beforeEach(() => {
  process.env.PAYPAL_CLIENT_ID = "client-id";
  process.env.PAYPAL_CLIENT_SECRET = "client-secret";
  clearPayPalToken();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearPayPalToken();
});

describe("401 re-authentication", () => {
  it("clears the cached token and replays the call once with a fresh one", async () => {
    const calls = stubFetch((call) => {
      if (call.path === "/v1/oauth2/token") return tokenReply(calls);
      return call.authorization === "Bearer TOKEN-1"
        ? json(401, { name: "AUTHENTICATION_FAILURE" })
        : json(200, { id: "ORD-1", status: "COMPLETED" });
    });

    const stale = await getPayPalToken();
    expect(stale).toBe("TOKEN-1");

    const res = await paypalRequest<{ id: string }>(
      "/v2/checkout/orders/ORD-1/capture",
      { method: "POST", token: stale },
    );

    expect(res.status).toBe(200);
    expect(res.data.id).toBe("ORD-1");

    // One extra token exchange, and the protected call attempted twice: the
    // 401 with the stale token, then the replay with the fresh one.
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /v1/oauth2/token",
      "POST /v2/checkout/orders/ORD-1/capture",
      "POST /v1/oauth2/token",
      "POST /v2/checkout/orders/ORD-1/capture",
    ]);
    expect(at(calls, 3).authorization).toBe("Bearer TOKEN-2");

    // The replay is the SAME request to PayPal — same idempotency key, so a
    // re-authenticated create cannot double-create.
    expect(at(calls, 3).requestId).toBe(at(calls, 1).requestId);
    expect(at(calls, 3).requestId).toBeTruthy();

    // The cache now holds the working token, so the next caller reuses it.
    expect(await getPayPalToken()).toBe("TOKEN-2");
  });

  it("gives up after one replay when the fresh token is refused too", async () => {
    const calls = stubFetch((call) =>
      call.path === "/v1/oauth2/token"
        ? tokenReply(calls)
        : json(401, { name: "AUTHENTICATION_FAILURE" }),
    );

    const stale = await getPayPalToken();
    const failure = await paypalRequest("/v1/billing/plans", {
      token: stale,
    }).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(PayPalApiError);
    expect((failure as PayPalApiError).status).toBe(401);

    // Exactly one re-auth: two token exchanges, two attempts at the call.
    expect(calls.filter((c) => c.path === "/v1/oauth2/token")).toHaveLength(2);
    expect(calls.filter((c) => c.path === "/v1/billing/plans")).toHaveLength(2);
  });

  it("never re-authenticates the token exchange itself", async () => {
    const calls = stubFetch(() => json(401, { error: "invalid_client" }));

    await expect(
      paypalRequest("/v1/oauth2/token", {
        method: "POST",
        token: "SOMEHOW-A-BEARER",
        formBody: "grant_type=client_credentials",
      }),
    ).rejects.toBeInstanceOf(PayPalApiError);

    expect(calls).toHaveLength(1);
  });
});

describe("Retry-After", () => {
  it("does not retry a 429 whose Retry-After outlives the retry budget", async () => {
    const calls = stubFetch(() =>
      json(429, { name: "RATE_LIMIT_REACHED" }, { "retry-after": "30" }),
    );

    const started = Date.now();
    const failure = (await paypalRequest("/v1/billing/plans", {
      token: "TOKEN-1",
    }).catch((err: unknown) => err)) as PayPalApiError;

    // No sleeping: the rate limit is reported, not waited out.
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(calls).toHaveLength(1);
    expect(failure.status).toBe(429);
    // The caller's own scheduler needs the full delay.
    expect(failure.retryAfterMs).toBe(30_000);
    expect(failure.message).toContain("Retry-After asked for 30s");
    expect(failure.message).toContain("not retried");
  });

  it("honours a Retry-After that fits the budget, in full", async () => {
    vi.useFakeTimers();
    const calls = stubFetch((call) =>
      calls.length === 1
        ? json(429, { name: "RATE_LIMIT_REACHED" }, { "retry-after": "2" })
        : json(200, { plans: [], path: call.path }),
    );

    const pending = paypalRequest("/v1/billing/plans", { token: "TOKEN-1" });

    // Still waiting a second in: the advised 2s is not shortened to the
    // exponential backoff's first step (300ms).
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_000);
    const res = await pending;

    expect(res.status).toBe(200);
    expect(calls).toHaveLength(2);
  });
});
