/**
 * The Requests page's replay Server Action (app/actions/requests.ts).
 *
 * The claims here are about what a developer reads when the replay does not
 * happen, because that is the half a round trip cannot teach them:
 *
 *  - the hop is loopback to PayPal Emulator's own proxy, so `fetch failed` means the
 *    dev server went away. The answer names the host it tried and the one
 *    thing the developer can do about it, rather than repeating undici;
 *  - a header line undici would reject is refused HERE, with the header
 *    named, so `Headers.append: "..." is an invalid header value` never
 *    reaches the browser. Both halves of the line are checked, because
 *    undici rejects an invalid name as well as an invalid value.
 *
 * A non-2xx answer from the target is a SUCCESS: the status is the thing the
 * replay exists to show. `success: false` means PayPal Emulator refused to send or
 * could not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import type * as RequestActions from "@/app/actions/requests";
import { clearPayPalToken } from "@/lib/paypal-api";
import { tempDataDir } from "../support/temp-data-dir";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The loopback host the action reads out of `headers()`, and the one
// `assertLocalRequest` accepts.
const LOCAL_HOST = "127.0.0.1:2999";
const requestHeaders = vi.hoisted(() => ({ host: "127.0.0.1:2999" }));

vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers(
      requestHeaders.host === "" ? {} : { host: requestHeaders.host },
    ),
}));

tempDataDir("replay-action", { environment: "offline", noForwardUrl: true });

let requests: typeof RequestActions;
let fetchMock: Mock;

/** The bearer the replay mints before it sends anything. */
function tokenAnswer(): Response {
  return new Response(
    JSON.stringify({ access_token: "test-token", expires_in: 32000 }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

/** Answers the token exchange, then whatever the test wants from the proxy. */
function reply(status: number, body: string, extra: HeadersInit = {}): void {
  fetchMock.mockImplementation(async (input: string) => {
    if (String(input).includes("/v1/oauth2/token")) return tokenAnswer();
    return new Response(body, {
      status,
      headers: { "content-type": "application/json", ...extra },
    });
  });
}

/** Answers the token exchange, then throws on the hop to the proxy. */
function proxyThrows(thrown: unknown): void {
  fetchMock.mockImplementation(async (input: string) => {
    if (String(input).includes("/v1/oauth2/token")) return tokenAnswer();
    throw thrown;
  });
}

function proxyNeverAnswers(): void {
  fetchMock.mockImplementation(
    async (input: string, init: RequestInit | undefined) => {
      if (String(input).includes("/v1/oauth2/token")) return tokenAnswer();
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("the replay sent no signal to the proxy"));
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    },
  );
}

/**
 * Nothing answers at all, mint included. Offline the mint is a call to
 * PayPal Emulator's own loopback (lib/env.ts:88-90), so a stopped dev server fails
 * THIS hop first and the proxy hop is never reached.
 */
function nothingAnswers(): void {
  fetchMock.mockImplementation(async () => {
    throw new TypeError("fetch failed");
  });
}

/** The token endpoint answers, and refuses. */
function mintRefused(): void {
  fetchMock.mockImplementation(async (input: string) => {
    if (String(input).includes("/v1/oauth2/token")) {
      return new Response(JSON.stringify({ error: "invalid_client" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error("the replay reached the proxy without a token");
  });
}

/**
 * The token endpoint trips the redirect fence: undici answers a 3xx with
 * `redirect: "error"`, surfacing a network error whose `cause` carries
 * "unexpected redirect" (lib/paypal-http.ts, `isUnexpectedRedirect`). This is
 * a null-status failure that is NOT an unreachable origin, so its own
 * diagnosis must survive rather than be reburied as a flaky network (#414
 * review).
 */
function mintRedirectFenced(): void {
  fetchMock.mockImplementation(async (input: string) => {
    if (String(input).includes("/v1/oauth2/token")) {
      throw new TypeError("fetch failed", {
        cause: new Error("unexpected redirect"),
      });
    }
    throw new Error("the replay reached the proxy without a token");
  });
}

/** The loopback call the replay made, or a failure saying it made none. */
function sent(): { url: string; init: RequestInit } {
  const call = fetchMock.mock.calls.find(
    (one) => !String(one[0]).includes("/v1/oauth2/token"),
  );
  if (!call) throw new Error("the replay sent nothing through the proxy");
  return { url: String(call[0]), init: (call[1] ?? {}) as RequestInit };
}

beforeEach(async () => {
  // The token cache lives on `globalThis` for the whole worker
  // (lib/paypal-api.ts:170) and `vi.unstubAllGlobals()` does not touch it, so
  // without this every test after the first would run on test one's token.
  // The two refusal cases below assert that NOTHING was fetched, which a
  // warm cache would satisfy even with the guard placed after the mint.
  clearPayPalToken();
  requestHeaders.host = LOCAL_HOST;
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  reply(200, JSON.stringify({ id: "ORD-1", status: "COMPLETED" }));
  requests = await import("@/app/actions/requests");
});

afterEach(() => {
  // Always, so a failed assertion inside a fake-timer test cannot leave the
  // rest of the file running on fake timers or a mocked console.
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("replayRecordedRequest", () => {
  it("sends the edited request through the proxy and answers with the status", async () => {
    const result = await requests.replayRecordedRequest({
      method: "GET",
      path: "/v2/checkout/orders/ORD-1",
      headerLines: "prefer: return=representation",
    });
    expect(result.success).toBe(true);
    expect(result.status).toBe(200);
    expect(sent().url).toBe(
      `http://${LOCAL_HOST}/api/paypal/v2/checkout/orders/ORD-1`,
    );
    expect(sent().init.headers).toMatchObject({
      prefer: "return=representation",
      authorization: "Bearer test-token",
      // PayPal Emulator's own call, so the proxy keeps it out of "your app" (#1052).
      "x-paypal-emulator-origin": "replay",
    });
    expect(sent().init.signal).toBeInstanceOf(AbortSignal);
    expect(sent().init.signal?.aborted).toBe(false);
  });

  it("names itself as a replay whatever origin an edited line claims", async () => {
    // fetch joins two spellings of one header into one value, which the
    // proxy would read as no origin at all and count as the app's.
    await requests.replayRecordedRequest({
      method: "GET",
      path: "/v2/checkout/orders/ORD-1",
      headerLines: "X-PayPal-Emulator-Origin: my-app",
    });
    expect(
      new Headers(sent().init.headers).get("x-paypal-emulator-origin"),
    ).toBe("replay");
  });

  it("stops waiting when its own proxy never answers", async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
      const controller = new AbortController();
      setTimeout(
        () =>
          controller.abort(
            new DOMException(
              "The operation was aborted due to timeout",
              "TimeoutError",
            ),
          ),
        milliseconds,
      );
      return controller.signal;
    });
    proxyNeverAnswers();

    const pending = requests.replayRecordedRequest({
      method: "GET",
      path: "/v2/checkout/orders/ORD-1",
      headerLines: "",
    });
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toEqual({
      success: false,
      error:
        `PayPal Emulator's own proxy on ${LOCAL_HOST} did not answer within 35 ` +
        "seconds. Check that the dev server is still running and send again.",
    });
    expect(AbortSignal.timeout).toHaveBeenCalledWith(35_000);
  });

  // undici says `fetch failed` and nothing else. The hop that failed is
  // loopback to PayPal Emulator's own proxy, so the answer names the host it tried and
  // the one thing the developer can do about it.
  it("says what to do when it cannot reach its own proxy", async () => {
    proxyThrows(new Error("fetch failed"));
    const result = await requests.replayRecordedRequest({
      method: "GET",
      path: "/v2/checkout/orders/ORD-1",
      headerLines: "",
    });
    expect(result).toEqual({
      success: false,
      error:
        `PayPal Emulator could not reach its own proxy on ${LOCAL_HOST}: fetch ` +
        "failed. Check that the dev server is still running and send again.",
    });
  });

  // A throw that is not an Error carries no message to quote, and the answer
  // still has to read as one sentence.
  it("keeps the sentence readable when the throw carries no message", async () => {
    proxyThrows("gone");
    const result = await requests.replayRecordedRequest({
      method: "GET",
      path: "/v2/checkout/orders/ORD-1",
      headerLines: "",
    });
    expect(result.error).toBe(
      `PayPal Emulator could not reach its own proxy on ${LOCAL_HOST}: the request ` +
        "could not be sent. Check that the dev server is still running and " +
        "send again.",
    );
  });

  // The mint runs BEFORE the proxy hop, and offline it dials PayPal Emulator's own
  // loopback, so a stopped dev server fails here and the developer used to
  // read undici's `fetch failed` wrapped in an internal about an OAuth path
  // (#414). What is pinned is PayPal Emulator's sentence, not undici's words.
  it("says what to check when its own emulator does not answer the mint", async () => {
    // A network mint failure walks paypalRequest's real retry budget
    // (DEFAULT_RETRIES with 300ms then 600ms backoff), so fake timers keep
    // the test off ~900ms of real sleep, the way verify-webhook-signature
    // does. The dropped cause is logged, so silence it here and assert it;
    // afterEach restores the timers and the spy even if an assertion throws.
    vi.useFakeTimers();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    nothingAnswers();
    const pending = requests.replayRecordedRequest({
      method: "GET",
      path: "/v2/checkout/orders/ORD-1",
      headerLines: "",
    });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result).toEqual({
      success: false,
      error:
        "PayPal Emulator could not mint a token for the replay: its own emulator on " +
        `${LOCAL_HOST} did not answer. Check that the dev server is still ` +
        "running and send again.",
    });
    // Two audiences: the reader got the sentence, the log got the detail.
    expect(logged).toHaveBeenCalled();
  });

  // A null-status failure that is NOT an unreachable origin: the redirect
  // fence #274 made loud. Its one-line diagnosis must survive rather than
  // become "check the connection", which would send the developer after the
  // wrong thing the fence exists to prevent (#414 review).
  it("keeps the redirect fence's own words rather than reburying it", async () => {
    mintRedirectFenced();
    const result = await requests.replayRecordedRequest({
      method: "GET",
      path: "/v2/checkout/orders/ORD-1",
      headerLines: "",
    });
    expect(result.error).toContain("Could not mint a token for the replay:");
    expect(result.error).toContain("something other than PayPal is answering");
    expect(result.error).not.toContain("did not answer");
    expect(result.error).not.toContain("dev server");
  });

  // The boundary either side of that: a mint that WAS answered and refused
  // is not an unreachable origin, so it keeps PayPal's own words and gains
  // no advice about a dev server that is plainly running.
  it("keeps the refusal when the mint was answered rather than missed", async () => {
    mintRefused();
    const result = await requests.replayRecordedRequest({
      method: "GET",
      path: "/v2/checkout/orders/ORD-1",
      headerLines: "",
    });
    expect(result.error).toContain("Could not mint a token for the replay:");
    expect(result.error).toContain("401");
    expect(result.error).not.toContain("dev server");
  });

  it("refuses a header value carrying a control character before it sends", async () => {
    const result = await requests.replayRecordedRequest({
      method: "GET",
      path: "/v2/checkout/orders/ORD-1",
      headerLines: "prefer: return=\u0001representation",
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain("prefer contains a control character.");
    expect(result.error).toContain("correct that header line and send again");
    expect(result.error).not.toMatch(/Headers\.append|invalid header/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a header name undici would reject, and names it", async () => {
    const result = await requests.replayRecordedRequest({
      method: "GET",
      path: "/v2/checkout/orders/ORD-1",
      headerLines: "x test: value",
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain("x test is not a header name");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
