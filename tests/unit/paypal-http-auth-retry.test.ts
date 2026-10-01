/**
 * The PayPal HTTP client's "don't make it worse" behaviours: what it does
 * with a 401, a rate limit, a deadline, and a run of transient failures.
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
 *
 * The deadline and the budget: every attempt has its own timeout, and the
 * backoff between attempts is capped. Both bound how long a Server Action or
 * a webhook forward can sit in front of an unresponsive PayPal, and neither
 * is visible to a caller until it is wrong.
 *
 * What the request carries: the arms of the credential, body and
 * idempotency-key decisions that no caller's own suite reaches. The arms
 * every mutation uses are pinned where those callers are
 * (paypal-api-mutators.test.ts, verify-webhook-signature.test.ts) rather than
 * a second time here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { at } from "../support/at";
import {
  hangUntilAborted,
  json,
  recordFetch,
  type RecordedCall,
} from "../support/fetch-recorder";

const env = vi.hoisted(() => ({
  API_BASE: "https://api-m.sandbox.paypal.com",
}));

vi.mock("@/lib/env", () => ({
  getApiBase: async () => env.API_BASE,
  isOffline: async () => false,
  getApprovalReturnUrls: () => ({
    returnUrl: "http://localhost:2999/approve",
    cancelUrl: "http://localhost:2999/approve?cancelled=1",
  }),
}));

// The pair now comes from the active stored profile, which would mean a real
// state file on disk. This file is about what the HTTP client does with a
// 401, not about where the credential came from, so the profile store is
// stubbed at its one entry point.
vi.mock("@/lib/credential-profiles", () => ({
  NO_SANDBOX_CREDENTIALS_MESSAGE:
    "No sandbox credentials: add a sandbox with + in the header.",
  resolveCredentials: async () => ({
    profileId: "auth-retry",
    label: "Auth retry",
    clientId: "client-id",
    secret: "client-secret",
  }),
}));

import {
  PayPalApiError,
  paypalRequest,
  type PayPalRequestInit,
} from "@/lib/paypal-http";
import { clearPayPalToken, getPayPalToken } from "@/lib/paypal-api";
import { tempDataDir } from "../support/temp-data-dir";

// Studio's PayPal client asks state.json whether the sandbox snapshot
// is on (#292) before every request, so it needs a data dir to ask.
tempDataDir("paypal-http-auth-retry");

/**
 * Stand in for the network, with the PayPal base stripped off every
 * recorded path. `reply` sees each request in the order Studio made it;
 * the returned array is the transcript to assert on.
 */
function stubFetch(
  reply: (call: RecordedCall) => Response | Promise<Response>,
): RecordedCall[] {
  return recordFetch(reply, { base: env.API_BASE });
}

/** A token endpoint that mints a new token on every exchange. */
function tokenReply(calls: RecordedCall[]): Response {
  const issued = calls.filter((c) => c.path === "/v1/oauth2/token").length;
  return json(200, { access_token: `TOKEN-${issued}`, expires_in: 32_400 });
}

beforeEach(() => {
  clearPayPalToken();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearPayPalToken();
});

/** Send one request against a peer that answers 200, and record it. */
async function sent(
  path: string,
  init: PayPalRequestInit,
): Promise<RecordedCall> {
  const calls = stubFetch(() => json(200, {}));
  await paypalRequest(path, init);
  return at(calls, 0);
}

describe("what the request carries", () => {
  it("sends a basic pair as Basic, under the only content type the exchange accepts", async () => {
    const call = await sent("/v1/oauth2/token", {
      method: "POST",
      basicAuth: "Y2xpZW50OnNlY3JldA==",
      formBody: "grant_type=client_credentials",
    });

    expect(call.headers.Authorization).toBe("Basic Y2xpZW50OnNlY3JldA==");
    expect(call.headers["Content-Type"]).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(call.body).toBe("grant_type=client_credentials");
  });

  it("sends no Authorization header at all when there is no credential", async () => {
    // Not an empty one: `Bearer undefined` is a header PayPal answers 401 to,
    // and the 401 path then spends a token exchange proving a credential that
    // was never the problem.
    const call = await sent("/v1/billing/plans", {});

    expect(Object.keys(call.headers)).not.toContain("Authorization");
  });

  it("ignores rawJsonBody when jsonBody is also given", async () => {
    // Documented at lib/paypal-http.ts:137-138. One caller passing both is a
    // mistake either way, and sending the object is the arm that cannot
    // silently defeat a signature check.
    const call = await sent("/v1/notifications/verify-webhook-signature", {
      method: "POST",
      token: "TOKEN-1",
      jsonBody: { verified: true },
      rawJsonBody: '{"verified":false}',
    });

    expect(call.body).toBe('{"verified":true}');
  });

  it("carries a supplied idempotency key on a method that generates none", async () => {
    // The generation rule is keyed on POST; the CARRYING rule is not. A
    // caller that passes a key has already decided the call is a replay of
    // one it made before, whatever the verb.
    const call = await sent("/v2/checkout/orders/ORD-1", {
      method: "PATCH",
      token: "TOKEN-1",
      requestId: "replay-of-ORD-1",
      jsonBody: {},
    });

    expect(call.headers["PayPal-Request-Id"]).toBe("replay-of-ORD-1");
  });
});

describe("401 re-authentication", () => {
  it("clears the cached token and replays the call once with a fresh one", async () => {
    const calls = stubFetch((call) => {
      if (call.path === "/v1/oauth2/token") return tokenReply(calls);
      return call.headers.Authorization === "Bearer TOKEN-1"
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
    expect(at(calls, 3).headers.Authorization).toBe("Bearer TOKEN-2");

    // The replay is the SAME request to PayPal — same idempotency key, so a
    // re-authenticated create cannot double-create.
    const replayed = at(calls, 3).headers["PayPal-Request-Id"];
    expect(replayed).toBe(at(calls, 1).headers["PayPal-Request-Id"]);
    expect(replayed).toBeTruthy();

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

describe("the per-attempt deadline", () => {
  it("gives up at timeoutMs and reports a timeout, not a network failure", async () => {
    vi.useFakeTimers();
    let aborted = false;
    const calls = stubFetch(({ signal }) => {
      if (!signal) throw new Error("the request carried no abort signal");
      return hangUntilAborted(signal, () => (aborted = true));
    });

    const pending = paypalRequest("/v1/billing/plans", {
      token: "TOKEN-1",
      timeoutMs: 250,
      retries: 0,
    }).catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(249);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(aborted).toBe(true);

    const failure = (await pending) as PayPalApiError;
    expect(calls).toHaveLength(1);
    expect(failure.status).toBeNull();
    // A caller that cannot tell a deadline from an unreachable host retries
    // the wrong one of the two (app/actions/result.ts reads `reason`).
    expect(failure.reason).toBe("timeout");
    expect(failure.message).toContain("no response within 250ms");
  });

  it("gives each attempt its own deadline rather than one for the whole call", async () => {
    vi.useFakeTimers();
    const starts: number[] = [];
    const aborts: number[] = [];
    const calls = stubFetch(({ signal }) => {
      if (!signal) throw new Error("the request carried no abort signal");
      starts.push(Date.now());
      return hangUntilAborted(signal, () => aborts.push(Date.now()));
    });

    const pending = paypalRequest("/v1/billing/plans", {
      token: "TOKEN-1",
      timeoutMs: 250,
      retries: 1,
    }).catch((err: unknown) => err);

    // Generously past both attempts and whatever backoff sits between them:
    // the claim is the length of each attempt, not the gap.
    await vi.advanceTimersByTimeAsync(30_000);
    await pending;

    expect(calls).toHaveLength(2);
    // The second attempt gets a full deadline of its own rather than
    // inheriting what the first one spent.
    expect(aborts.map((abortedAt, i) => abortedAt - (starts[i] ?? 0))).toEqual([
      250, 250,
    ]);
  });
});

describe("the retry budget for a transient status", () => {
  it("dials a 503 retries + 1 times and then reports it", async () => {
    vi.useFakeTimers();
    const calls = stubFetch(() => json(503, { name: "SERVICE_UNAVAILABLE" }));

    const pending = paypalRequest("/v1/billing/plans", {
      token: "TOKEN-1",
      retries: 2,
    }).catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(300 + 600);
    const failure = (await pending) as PayPalApiError;

    expect(calls).toHaveLength(3);
    expect(failure.status).toBe(503);
    // The last answer, not a synthesized "gave up": the body PayPal sent is
    // what names the outage.
    expect(failure.body).toEqual({ name: "SERVICE_UNAVAILABLE" });
  });

  it("never backs off longer than 5s, however many attempts have failed", async () => {
    // 300 * 2^5 is 9.6s. Uncapped, a run of transient failures parks the
    // Server Action that is waiting on it for the better part of a minute.
    vi.useFakeTimers();
    const calls = stubFetch(() => json(503, { name: "SERVICE_UNAVAILABLE" }));

    const pending = paypalRequest("/v1/billing/plans", {
      token: "TOKEN-1",
      retries: 6,
    }).catch((err: unknown) => err);

    // Through the first five gaps: 300, 600, 1200, 2400, 4800.
    await vi.advanceTimersByTimeAsync(9_300);
    expect(calls).toHaveLength(6);

    // The sixth gap would be 9.6s uncapped, and is 5s.
    await vi.advanceTimersByTimeAsync(4_999);
    expect(calls).toHaveLength(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(7);

    await pending;
  });

  it("keeps a rate-limit body PayPal did not send as JSON in the refusal", async () => {
    // A proxy in front of PayPal answers a rate limit with plain text, and
    // that text is the only thing saying which limit was hit.
    const calls = stubFetch(
      () =>
        new Response("Too many requests from this app", {
          status: 429,
          headers: { "retry-after": "30" },
        }),
    );

    const failure = (await paypalRequest("/v1/billing/plans", {
      token: "TOKEN-1",
    }).catch((err: unknown) => err)) as PayPalApiError;

    expect(calls).toHaveLength(1);
    expect(failure.message).toContain(
      "Too many requests from this app — not retried",
    );
  });
});
