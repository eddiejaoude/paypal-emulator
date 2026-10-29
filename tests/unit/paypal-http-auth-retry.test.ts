/**
 * The PayPal HTTP client's "don't make it worse" behaviours: what it does
 * with a 401, a rate limit, a deadline, and a run of transient failures.
 *
 * Re-authentication: a cached access token lives 9 hours, so a secret rotated
 * (or an app revoked) mid-session means every later call carries a token
 * PayPal has stopped honouring. One 401 must re-exchange the credential pair
 * that issued the refused token, and only that pair, then replay the request
 * with the fresh token: exactly once, never in a loop, never for the token
 * exchange itself, and never as a different profile than the token's (#837).
 *
 * Retry-After: PayPal's rate-limit answer names how long to wait. PayPal Emulator's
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
 *
 * What a refused token exchange tells the reader (#826): the 401 copy and
 * the reference it logs belong to `mintToken` in lib/paypal-api.ts, but they
 * are pinned here because this is the file with the token-exchange harness,
 * and because the rotated-secret case, a refused re-exchange inside the 401
 * re-authentication above, is this file's own territory.
 *
 * The API Requests row (#1239): a write PayPal Emulator sends itself is one
 * row for the call's final outcome, retries and re-authentication included,
 * and a read, the token exchange or an opted-out call is none. Pinned here
 * because the retries it must collapse are this file's harness.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { at } from "../support/at";
import {
  hangUntilAborted,
  json,
  recordFetch,
  type RecordedCall,
} from "../support/fetch-recorder";

const env = vi.hoisted(() => ({
  API_BASE: "https://api-m.sandbox.paypal.com",
  offline: false,
}));

vi.mock("@/lib/env", () => ({
  getApiBase: async () => env.API_BASE,
  getSandboxApiBase: () => env.API_BASE,
  isOffline: async () => env.offline,
  getApprovalReturnUrls: () => ({
    returnUrl: "http://localhost:2999/approve",
    cancelUrl: "http://localhost:2999/approve?cancelled=1",
  }),
}));

// The ACTIVE pair comes from the active stored profile, which would mean a
// real state file on disk. This file is about what the HTTP client does with
// a 401, not about where the credential came from, so the active profile is
// stubbed at its one entry point. A named profile (getPayPalTokenForProfile)
// is read from the temp data dir's state file, written per test.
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
import { getApiLogs } from "@/lib/api-log-store";
import { withCallOrigin } from "@/lib/call-origin";
import { getDb } from "@/lib/db";
import {
  clearPayPalToken,
  getPayPalToken,
  getPayPalTokenForProfile,
  refreshPayPalToken,
} from "@/lib/paypal-api";
import { ADD_SANDBOX_HINT } from "@/lib/setup-credentials";
import { setStoredProfiles, testProfile } from "../support/credential-profiles";
import { tempDataDir } from "../support/temp-data-dir";

// PayPal Emulator's PayPal client asks state.json whether the sandbox snapshot
// is on (#292) before every request, so it needs a data dir to ask.
tempDataDir("paypal-http-auth-retry");

/**
 * Stand in for the network, with the PayPal base stripped off every
 * recorded path. `reply` sees each request in the order PayPal Emulator made it;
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

/** The client id of the pair a token exchange was asked for. */
function exchangedClientId(call: RecordedCall): string {
  const basic = (call.headers.Authorization ?? "").replace(/^Basic /, "");
  const pair = Buffer.from(basic, "base64").toString("utf8");
  return pair.slice(0, pair.indexOf(":"));
}

/**
 * A token endpoint that mints a new token on every exchange, naming the
 * client id it was minted for, the way a real PayPal token belongs to one
 * app: `client-a-TOKEN-2` is the second token minted for `client-a`.
 */
function pairTokenReply(call: RecordedCall, calls: RecordedCall[]): Response {
  const clientId = exchangedClientId(call);
  const issued = calls.filter(
    (c) => c.path === "/v1/oauth2/token" && exchangedClientId(c) === clientId,
  ).length;
  return json(200, {
    access_token: `${clientId}-TOKEN-${issued}`,
    expires_in: 32_400,
  });
}

beforeEach(() => {
  clearPayPalToken();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearPayPalToken();
  env.offline = false;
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
    // Documented at lib/paypal-http.ts:164-165. One caller passing both is a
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

  describe("a token minted for a profile that is not the active one", () => {
    /** The profile the token belongs to. The ACTIVE pair is `client-id`. */
    const OWNER_ID = "profile-a";

    beforeEach(async () => {
      await setStoredProfiles([
        testProfile({
          id: OWNER_ID,
          label: "Profile A",
          clientId: "client-a",
          secret: "secret-a",
        }),
      ]);
    });

    it("re-exchanges that profile's pair, and the active profile's token survives", async () => {
      const calls = stubFetch((call) => {
        if (call.path === "/v1/oauth2/token")
          return pairTokenReply(call, calls);
        return call.headers.Authorization === "Bearer client-a-TOKEN-1"
          ? json(401, { name: "AUTHENTICATION_FAILURE" })
          : json(200, { verification_status: "SUCCESS" });
      });
      const active = await getPayPalToken();
      const owner = await getPayPalTokenForProfile(OWNER_ID);
      expect([active, owner]).toEqual([
        "client-id-TOKEN-1",
        "client-a-TOKEN-1",
      ]);

      const res = await paypalRequest(
        "/v1/notifications/verify-webhook-signature",
        { method: "POST", token: owner, jsonBody: {} },
      );

      expect(res.status).toBe(200);
      // The replay carried a fresh token for the SAME app. A token for the
      // active app would ask PayPal as somebody else.
      const exchanges = calls.filter((c) => c.path === "/v1/oauth2/token");
      expect(exchanges.map(exchangedClientId)).toEqual([
        "client-id",
        "client-a",
        "client-a",
      ]);
      expect(at(calls, calls.length - 1).headers.Authorization).toBe(
        "Bearer client-a-TOKEN-2",
      );
      // Only the refused pair was dropped: the active token is still cached,
      // and the owner's cache holds its replacement. Neither costs another
      // exchange.
      expect(await getPayPalToken()).toBe(active);
      expect(await getPayPalTokenForProfile(OWNER_ID)).toBe("client-a-TOKEN-2");
      expect(calls.filter((c) => c.path === "/v1/oauth2/token")).toHaveLength(
        3,
      );
    });

    it("hands a caller still holding the refused token its replacement, without another exchange", async () => {
      const calls = stubFetch((call) => {
        if (call.path === "/v1/oauth2/token")
          return pairTokenReply(call, calls);
        return call.headers.Authorization === "Bearer client-a-TOKEN-1"
          ? json(401, { name: "AUTHENTICATION_FAILURE" })
          : json(200, {});
      });
      const stale = await getPayPalTokenForProfile(OWNER_ID);
      await paypalRequest("/v1/billing/plans", { token: stale });

      // A second call that read the token before the first one replaced it.
      const res = await paypalRequest("/v1/billing/plans", { token: stale });

      expect(res.status).toBe(200);
      expect(at(calls, calls.length - 1).headers.Authorization).toBe(
        "Bearer client-a-TOKEN-2",
      );
      expect(calls.filter((c) => c.path === "/v1/oauth2/token")).toHaveLength(
        2,
      );
    });

    it("401s that land while the replacement is being minted share its one exchange", async () => {
      // A burst of deliveries verified with one revoked token: every refresh
      // starts before the first replacement exists. One token call, and
      // every caller holds the same replacement, so none is orphaned.
      const calls = stubFetch((call) => pairTokenReply(call, calls));
      const stale = await getPayPalTokenForProfile(OWNER_ID);

      const fresh = await Promise.all([
        refreshPayPalToken(stale),
        refreshPayPalToken(stale),
        refreshPayPalToken(stale),
      ]);

      expect(fresh).toEqual([
        "client-a-TOKEN-2",
        "client-a-TOKEN-2",
        "client-a-TOKEN-2",
      ]);
      expect(calls).toHaveLength(2);
      // The one that won is cached for the next caller.
      expect(await getPayPalTokenForProfile(OWNER_ID)).toBe("client-a-TOKEN-2");
      expect(calls).toHaveLength(2);
    });

    it("callers that find no token at the same moment share one exchange", async () => {
      const calls = stubFetch((call) => pairTokenReply(call, calls));

      const tokens = await Promise.all([
        getPayPalTokenForProfile(OWNER_ID),
        getPayPalTokenForProfile(OWNER_ID),
      ]);

      expect(tokens).toEqual(["client-a-TOKEN-1", "client-a-TOKEN-1"]);
      expect(calls).toHaveLength(1);
    });
  });

  it("does not replay a token no exchange issued as the active profile", async () => {
    // Nothing says which app this token belongs to, so there is no pair to
    // re-exchange, and the active pair is not a stand-in for it.
    const calls = stubFetch((call) =>
      call.path === "/v1/oauth2/token"
        ? pairTokenReply(call, calls)
        : json(401, { name: "AUTHENTICATION_FAILURE" }),
    );

    const failure = await paypalRequest("/v1/billing/plans", {
      token: "BROUGHT-ITS-OWN",
    }).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(PayPalApiError);
    expect((failure as PayPalApiError).status).toBe(401);
    expect(calls.map((c) => c.path)).toEqual(["/v1/billing/plans"]);
  });
});

describe("a refused token exchange, in the reader's words (#826)", () => {
  let reported: MockInstance<typeof console.error>;

  beforeEach(() => {
    reported = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    reported.mockRestore();
  });

  /** The message `attempt` was refused with, or "" when it succeeded. */
  async function refusal(
    attempt: () => Promise<unknown> = getPayPalToken,
  ): Promise<string> {
    return attempt().then(
      () => "",
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
  }

  /** The reference a refusal's last sentence names. */
  function referenceIn(message: string): string {
    const reference = /under reference ([0-9a-f]{8})\.$/.exec(message)?.[1];
    expect(reference).toBeDefined();
    return reference ?? "";
  }

  /** The Nth line the refusals wrote to the terminal. */
  function loggedLine(index: number): string {
    return String(at(reported.mock.calls, index)[0]);
  }

  it("says what happened, what it stopped and what to do, and logs PayPal's answer under the reference it quotes", async () => {
    stubFetch(() =>
      json(
        401,
        {
          error: "invalid_client",
          error_description: "Client Authentication failed",
        },
        { "paypal-debug-id": "f00dfeed1234" },
      ),
    );

    const message = await refusal();

    expect(message).toMatch(
      /^PayPal refused the credentials in "Auth retry" \(401\), so nothing was read from or sent to that sandbox\. /,
    );
    // Composed from the constant the sentence composes, so moving the
    // control changes one definition and not this assertion.
    expect(message).toContain(
      "PayPal Emulator only accepts the pair from the Sandbox tab of your PayPal app, " +
        `not the Live tab. Add the sandbox again ${ADD_SANDBOX_HINT}.`,
    );
    // None of PayPal's own answer reaches the copy: no JSON, no OAuth error
    // code, no description, no debug id.
    for (const internal of [
      "{",
      "invalid_client",
      "Client Authentication failed",
      "f00dfeed1234",
    ]) {
      expect(message).not.toContain(internal);
    }
    const reference = referenceIn(message);
    expect(reported).toHaveBeenCalledTimes(1);
    const logged = loggedLine(0);
    expect(logged).toMatch(/^\[paypal-emulator\] /);
    expect(logged).toContain(`reference ${reference}`);
    expect(logged).toContain('PayPal refused the credentials in "Auth retry"');
    expect(logged).toContain(
      '{"error":"invalid_client","error_description":"Client Authentication failed"}',
    );
    expect(logged).toContain("f00dfeed1234");
  });

  it("gives each refusal its own reference, so two log lines are never confused", async () => {
    // A refused exchange is not cached, so the second call asks PayPal again
    // and is refused again: two refusals, two lines, two references.
    stubFetch(() => json(401, { error: "invalid_client" }));

    const first = referenceIn(await refusal());
    const second = referenceIn(await refusal());

    expect(first).not.toBe(second);
    expect(reported).toHaveBeenCalledTimes(2);
    expect(loggedLine(0)).toContain(first);
    expect(loggedLine(1)).toContain(second);
  });

  it("still points at the log when PayPal refused with no body at all", async () => {
    stubFetch(() => new Response(null, { status: 401 }));

    const message = await refusal();

    const reference = referenceIn(message);
    const logged = loggedLine(0);
    expect(logged).toContain(`reference ${reference}`);
    expect(logged).toContain("failed (401)");
    expect(logged).not.toContain("null");
  });

  it("leaves a refusal that is not a 401 as the PayPalApiError its caller classifies", async () => {
    stubFetch(() => json(400, { error: "unsupported_grant_type" }));

    await expect(getPayPalToken()).rejects.toBeInstanceOf(PayPalApiError);
    expect(reported).not.toHaveBeenCalled();
  });

  describe("a secret rotated mid-session: the bearer call's 401, then a refused re-exchange", () => {
    /** The bearer call PayPal stops honouring once the secret changes. */
    const read = () =>
      getPayPalToken().then((token) =>
        paypalRequest("/v1/billing/plans", { token }),
      );

    it("surfaces the re-exchange's sentence, not the bearer call's raw JSON", async () => {
      const calls = stubFetch((call) => {
        if (call.path !== "/v1/oauth2/token") {
          return json(401, { name: "AUTHENTICATION_FAILURE" });
        }
        // The first exchange, before the rotation, is granted; the
        // re-exchange with the old secret is not.
        const exchanges = calls.filter((c) => c.path === "/v1/oauth2/token");
        return exchanges.length === 1
          ? tokenReply(calls)
          : json(401, { error: "invalid_client" });
      });

      const message = await refusal(read);

      expect(message).toMatch(
        /^PayPal refused the credentials in "Auth retry" \(401\)/,
      );
      expect(message).not.toContain("AUTHENTICATION_FAILURE");
      expect(message).not.toContain("{");
      // The one line logged is the one the sentence names: no orphan.
      expect(reported).toHaveBeenCalledTimes(1);
      expect(loggedLine(0)).toContain(`reference ${referenceIn(message)}`);
    });

    it("keeps the bearer call's own 401 when the re-exchange failed for a reason that is not the pair", async () => {
      // A 400 from the token endpoint stays a PayPalApiError (no sentence,
      // no reference), so it says nothing about the credentials and the
      // original refusal is still the better answer.
      const calls = stubFetch((call) => {
        if (call.path !== "/v1/oauth2/token") {
          return json(401, { name: "AUTHENTICATION_FAILURE" });
        }
        const exchanges = calls.filter((c) => c.path === "/v1/oauth2/token");
        return exchanges.length === 1
          ? tokenReply(calls)
          : json(400, { error: "unsupported_grant_type" });
      });

      const failure = await read().catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PayPalApiError);
      expect((failure as PayPalApiError).path).toBe("/v1/billing/plans");
      expect(reported).not.toHaveBeenCalled();
    });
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
    expect(failure.message).toContain("Not retried");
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
      "Too many requests from this app. Not retried",
    );
  });
});

describe("the API Requests row (#1239)", () => {
  beforeEach(async () => {
    const db = await getDb();
    await db.batch(
      ["DELETE FROM api_logs", "DELETE FROM api_log_resources"],
      "write",
    );
  });

  it("records one row per write, with the masked credential and the key it sent", async () => {
    stubFetch(() => json(201, { id: "ORD-ROW-1", status: "CREATED" }));
    await paypalRequest("/v2/checkout/orders", {
      method: "POST",
      token: "TOKEN-SECRET-1",
      requestId: "key-1239",
      jsonBody: { intent: "CAPTURE" },
    });

    const logs = await getApiLogs(10);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      method: "POST",
      path: "/v2/checkout/orders",
      status: 201,
      target: "sandbox",
      origin: "dashboard",
      requestId: "key-1239",
      requestHeaders: {
        authorization: "Bearer ••••••••",
        "content-type": "application/json",
        "paypal-request-id": "key-1239",
      },
      responseHeaders: { "content-type": "application/json" },
      requestBody: JSON.stringify({ intent: "CAPTURE" }),
      responseBody: JSON.stringify({ id: "ORD-ROW-1", status: "CREATED" }),
    });
    expect(JSON.stringify(logs)).not.toContain("TOKEN-SECRET-1");
    expect(logs[0]).not.toHaveProperty("sessionId");
  });

  it("records nothing for a read, the token exchange or a call that opted out", async () => {
    stubFetch(() => json(200, { access_token: "A", expires_in: 1 }));
    await paypalRequest("/v1/billing/plans", { token: "TOKEN-1" });
    await paypalRequest("/v1/oauth2/token", {
      method: "POST",
      basicAuth: "Y2xpZW50OnNlY3JldA==",
      formBody: "grant_type=client_credentials",
    });
    await paypalRequest("/v1/notifications/verify-webhook-signature", {
      method: "POST",
      token: "TOKEN-1",
      rawJsonBody: "{}",
      record: false,
    });

    expect(await getApiLogs(10)).toEqual([]);
  });

  it("records Forget token, with the token it ends masked", async () => {
    stubFetch(() => new Response(null, { status: 200 }));
    await paypalRequest("/v1/oauth2/token/terminate", {
      method: "POST",
      basicAuth: "Y2xpZW50OnNlY3JldA==",
      formBody: "token=TOKEN-TO-FORGET&token_type_hint=ACCESS_TOKEN",
    });

    const [row] = await getApiLogs(10);
    expect(row?.path).toBe("/v1/oauth2/token/terminate");
    expect(row?.requestHeaders.authorization).toBe("Basic ••••••••");
    expect(row?.requestBody).toBe(
      "token=••••••••&token_type_hint=ACCESS_TOKEN",
    );
  });

  it("records a call retried after two rate limits as one row with the final status", async () => {
    vi.useFakeTimers();
    const calls = stubFetch(() =>
      calls.length <= 2
        ? json(429, { name: "RATE_LIMIT_REACHED" }, { "retry-after": "1" })
        : json(201, { id: "ORD-RETRIED" }),
    );
    const pending = paypalRequest("/v2/checkout/orders", {
      method: "POST",
      token: "TOKEN-1",
      jsonBody: {},
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await pending).status).toBe(201);
    vi.useRealTimers();

    expect(calls).toHaveLength(3);
    const logs = await getApiLogs(10);
    expect(logs.map((log) => log.status)).toEqual([201]);
    // The key every attempt carried, generated once.
    expect(logs[0]?.requestId).toBe(at(calls, 0).headers["PayPal-Request-Id"]);
  });

  it("records a 401 and its re-authenticated retry as one row with the retry's status", async () => {
    const calls = stubFetch((call) => {
      if (call.path === "/v1/oauth2/token") return tokenReply(calls);
      return call.headers.Authorization === "Bearer TOKEN-1"
        ? json(401, { name: "AUTHENTICATION_FAILURE" })
        : json(201, { id: "ORD-REAUTH" });
    });
    await getPayPalToken();
    await paypalRequest("/v2/checkout/orders", {
      method: "POST",
      token: "TOKEN-1",
      jsonBody: {},
    });

    const logs = await getApiLogs(10);
    expect(logs.map((log) => [log.path, log.status])).toEqual([
      ["/v2/checkout/orders", 201],
    ]);
  });

  it("records a network failure as status 0 with the message, and still throws it", async () => {
    stubFetch(() => {
      throw new TypeError("fetch failed");
    });
    const failure = await paypalRequest("/v2/checkout/orders", {
      method: "POST",
      token: "TOKEN-1",
      jsonBody: {},
      retries: 0,
    }).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(PayPalApiError);
    const [row] = await getApiLogs(10);
    expect(row).toMatchObject({ status: 0, responseHeaders: {} });
    expect(row?.responseBody).toBe((failure as PayPalApiError).message);
  });

  it("records a refusal with its status and PayPal's body", async () => {
    stubFetch(() =>
      json(
        422,
        { name: "UNPROCESSABLE_ENTITY", debug_id: "dbg-422" },
        { "paypal-debug-id": "dbg-422" },
      ),
    );
    await paypalRequest("/v2/checkout/orders/ORD-1/capture", {
      method: "POST",
      token: "TOKEN-1",
    }).catch((err: unknown) => err);

    const [row] = await getApiLogs(10);
    expect(row).toMatchObject({
      status: 422,
      debugId: "dbg-422",
      responseHeaders: {
        "content-type": "application/json",
        "paypal-debug-id": "dbg-422",
      },
    });
    expect(row?.responseBody).toContain("UNPROCESSABLE_ENTITY");
  });

  it("names the emulator offline, the sandbox for an explicit base, and an MCP tool's call as mcp", async () => {
    env.offline = true;
    stubFetch(() => json(201, {}));
    await withCallOrigin("mcp", () =>
      paypalRequest("/v2/checkout/orders", {
        method: "POST",
        token: "TOKEN-1",
        jsonBody: {},
      }),
    );
    await paypalRequest("/v1/catalogs/products", {
      method: "POST",
      token: "TOKEN-1",
      jsonBody: {},
      baseUrl: env.API_BASE,
    });

    const logs = await getApiLogs(10);
    // Both may share a millisecond, so the order is not the claim.
    expect(
      logs.map((log) => [log.path, log.target, log.origin]).sort(),
    ).toEqual([
      ["/v1/catalogs/products", "sandbox", "dashboard"],
      ["/v2/checkout/orders", "emulator", "mcp"],
    ]);
  });
});
