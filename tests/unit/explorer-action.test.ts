/**
 * The API Explorer's two Server Actions.
 *
 * Both are public HTTP endpoints that anyone on the machine can call with any
 * arguments, and one of them attaches the developer's credentials to an
 * outbound request. So the claims here are about the boundary rather than
 * about the happy path:
 *
 *  - the catalog decides WHAT is called. A draft chooses an operation id and
 *    fills in values; it cannot name a method, a path, or a header the proxy
 *    does not forward;
 *  - a draft that breaks PayPal's published contract is refused HERE, with the
 *    field named, and `fetch` is never reached. A round trip that comes back
 *    `MISSING_REQUIRED_PARAMETER` teaches nothing the document already said;
 *  - an unbounded string from a browser is refused before it becomes an
 *    unbounded parse or an unbounded lookup;
 *  - the answer is redacted before it is shown, because the response pane is
 *    a display surface exactly as the request log is, and a vault answer
 *    carries a card number.
 *
 * A non-2xx answer is a SUCCESS: an HTTP status is the thing the page exists
 * to show. `success: false` means PayPal Emulator refused to send or could not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import type * as ExplorerActions from "@/app/actions/explorer";
import type { ExplorerDraft } from "@/lib/explorer/request";
import { clearPayPalToken } from "@/lib/paypal-api";
import { tempDataDir } from "../support/temp-data-dir";
import { at } from "../support/at";
import { loopbackRequest } from "../support/loopback-request";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The loopback host every action reads out of `headers()`, and the one
// `assertLocalRequest` accepts.
const LOCAL_HOST = "127.0.0.1:2999";
const requestHeaders = vi.hoisted(() => ({ host: "127.0.0.1:2999" }));

vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers(
      requestHeaders.host === "" ? {} : { host: requestHeaders.host },
    ),
}));

tempDataDir("explorer-action", {
  environment: "offline",
  noForwardUrl: true,
});

let explorer: typeof ExplorerActions;
let fetchMock: Mock;

/** A draft with nothing filled in, for the operation under test. */
function draft(
  operationId: string,
  overrides: Partial<ExplorerDraft> = {},
): ExplorerDraft {
  return {
    operationId,
    pathParams: {},
    queryParams: {},
    headers: {},
    ...overrides,
  };
}

/** The loopback call the action made, or a failure saying it made none. */
function sent(): { url: string; init: RequestInit } {
  const call = fetchMock.mock.calls.find(
    (one) => !String(one[0]).includes("/v1/oauth2/token"),
  );
  if (!call) throw new Error("the action sent nothing through the proxy");
  return { url: String(call[0]), init: (call[1] ?? {}) as RequestInit };
}

function headerOf(name: string): string | undefined {
  const declared = sent().init.headers;
  if (!declared || typeof declared !== "object" || Array.isArray(declared)) {
    return undefined;
  }
  const entry = Object.entries(declared as Record<string, string>).find(
    ([key]) => key.toLowerCase() === name.toLowerCase(),
  );
  return entry?.[1];
}

/** Answers the token exchange, then whatever the test wants from the proxy. */
function reply(status: number, body: string, extra: HeadersInit = {}): void {
  fetchMock.mockImplementation(async (input: string) => {
    if (String(input).includes("/v1/oauth2/token")) {
      return new Response(
        JSON.stringify({ access_token: "test-token", expires_in: 32000 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(body, {
      status,
      headers: { "content-type": "application/json", ...extra },
    });
  });
}

function proxyNeverAnswers(): void {
  fetchMock.mockImplementation(
    async (input: string, init: RequestInit | undefined) => {
      if (String(input).includes("/v1/oauth2/token")) {
        return new Response(
          JSON.stringify({ access_token: "test-token", expires_in: 32000 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("the Explorer sent no signal to the proxy"));
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    },
  );
}

beforeEach(async () => {
  requestHeaders.host = LOCAL_HOST;
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  reply(201, JSON.stringify({ id: "ORD-1", status: "CREATED" }));
  explorer = await import("@/app/actions/explorer");
});

afterEach(() => {
  // Always, so a failed assertion inside a fake-timer test cannot leave the
  // rest of the file running on fake timers or a mocked console.
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("loadExplorerOperation", () => {
  it("answers one operation with the $ref table it reaches", async () => {
    const result = await explorer.loadExplorerOperation(
      "POST /v1/catalogs/products",
    );
    expect(result.success).toBe(true);
    expect(result.detail?.operation.method).toBe("POST");
    expect(result.detail?.operation.summary).not.toBe("");
    expect(Object.keys(result.detail?.schemas ?? {}).length).toBeGreaterThan(0);
  });

  it("refuses an id nothing published, naming how to regenerate the catalog", async () => {
    const result = await explorer.loadExplorerOperation("POST /nope");
    expect(result.success).toBe(false);
    expect(result.error).toContain("scripts/vendor-openapi.mjs");
  });

  it("refuses an oversized id before it becomes a lookup", async () => {
    const result = await explorer.loadExplorerOperation("x".repeat(201));
    expect(result.success).toBe(false);
    expect(result.error).toContain("200");
  });

  it("refuses a cross-origin call rather than answering it", async () => {
    requestHeaders.host = "paypal-emulator.example.com";
    await expect(
      explorer.loadExplorerOperation("POST /v2/checkout/orders"),
    ).rejects.toThrow();
  });
});

describe("sendExplorerRequest", () => {
  it("sends a conforming draft through the loopback proxy and reports the answer", async () => {
    const result = await explorer.sendExplorerRequest(
      draft("POST /v2/checkout/orders", {
        headers: { "PayPal-Request-Id": "paypal-emulator-fixed-1" },
        body: JSON.stringify({
          intent: "CAPTURE",
          purchase_units: [
            { amount: { currency_code: "USD", value: "10.00" } },
          ],
        }),
      }),
    );

    expect(result).toMatchObject({
      success: true,
      status: 201,
      target: "emulator",
      requestId: "paypal-emulator-fixed-1",
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(sent().url).toBe(
      `http://${LOCAL_HOST}/api/paypal/v2/checkout/orders`,
    );
    expect(sent().init.method).toBe("POST");
    expect(headerOf("authorization")).toBe("Bearer test-token");
    expect(headerOf("content-type")).toBe("application/json");
    expect(sent().init.signal).toBeInstanceOf(AbortSignal);
    expect(sent().init.signal?.aborted).toBe(false);
  });

  it("stops waiting when its own proxy never answers", async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
      const controller = new AbortController();
      setTimeout(
        () =>
          controller.abort(
            new TypeError("fetch failed", {
              cause: new DOMException(
                "The operation was aborted due to timeout",
                "TimeoutError",
              ),
            }),
          ),
        milliseconds,
      );
      return controller.signal;
    });
    proxyNeverAnswers();

    const pending = explorer.sendExplorerRequest(
      draft("GET /v2/checkout/orders/{id}", {
        pathParams: { id: "ORD-1" },
      }),
    );
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toEqual({
      success: false,
      error:
        `PayPal Emulator's own proxy on ${LOCAL_HOST} did not answer within 35 ` +
        "seconds. Check that the dev server is still running and send again.",
    });
    expect(AbortSignal.timeout).toHaveBeenCalledWith(35_000);
  });

  it("takes the method and path from the catalog, not from the draft", async () => {
    await explorer.sendExplorerRequest(
      draft("GET /v2/checkout/orders/{id}", {
        pathParams: { id: "ORD-4KJ2M9" },
        // Undeclared, so it is dropped rather than appended.
        queryParams: { evil: "1" },
      }),
    );
    expect(sent().url).toBe(
      `http://${LOCAL_HOST}/api/paypal/v2/checkout/orders/ORD-4KJ2M9`,
    );
    expect(sent().init.method).toBe("GET");
    expect(sent().init.body).toBeUndefined();
  });

  it("never forwards an Authorization a draft supplies", async () => {
    await explorer.sendExplorerRequest(
      draft("GET /v2/checkout/orders/{id}", {
        pathParams: { id: "ORD-1" },
        headers: { Authorization: "Bearer stolen" },
      }),
    );
    expect(headerOf("authorization")).toBe("Bearer test-token");
  });

  it("names the test scenario to the proxy, alongside the negative-testing header it inserted", async () => {
    await explorer.sendExplorerRequest(
      draft("POST /v2/checkout/orders/{id}/capture", {
        pathParams: { id: "ORD-1" },
        headers: {
          "PayPal-Mock-Response":
            '{"mock_application_codes":"INSTRUMENT_DECLINED"}',
        },
        scenarioId: "mock-INSTRUMENT_DECLINED",
      }),
    );
    // The scenario travels on the loopback hop only; the recording proxy
    // stores it and forwards neither it nor anything it does not allow.
    expect(headerOf("x-paypal-emulator-scenario")).toBe(
      "mock-INSTRUMENT_DECLINED",
    );
    expect(headerOf("PayPal-Mock-Response")).toBe(
      '{"mock_application_codes":"INSTRUMENT_DECLINED"}',
    );
  });

  it("refuses a test scenario PayPal does not document for the operation, before sending", async () => {
    for (const scenarioId of ["decline-CCREJECT-IF", "no-such-scenario"]) {
      const result = await explorer.sendExplorerRequest(
        draft("POST /v2/checkout/orders/{id}/capture", {
          pathParams: { id: "ORD-1" },
          scenarioId,
        }),
      );
      expect(result.success, scenarioId).toBe(false);
      expect(result.error, scenarioId).toContain(
        "PayPal does not document that test scenario",
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a test scenario whose inserted values were edited away, before sending", async () => {
    const declineDraft = (name: string) =>
      draft("POST /v2/checkout/orders", {
        body: JSON.stringify({
          intent: "CAPTURE",
          purchase_units: [
            { amount: { currency_code: "USD", value: "10.00" } },
          ],
          payment_source: {
            card: {
              number: "4012888888881881",
              expiry: `${new Date().getUTCFullYear() + 3}-12`,
              name,
            },
          },
        }),
        scenarioId: "decline-CCREJECT-IF",
      });

    const edited = await explorer.sendExplorerRequest(declineDraft("Ada"));
    expect(edited.success).toBe(false);
    expect(edited.error).toContain("(payment_source.card.name)");
    expect(fetchMock).not.toHaveBeenCalled();

    // The same draft with the trigger still in place is sent, scenario and all.
    const kept = await explorer.sendExplorerRequest(
      declineDraft("CCREJECT-IF"),
    );
    expect(kept.success).toBe(true);
    expect(headerOf("x-paypal-emulator-scenario")).toBe("decline-CCREJECT-IF");
  });

  it("refuses a draft that breaks the published contract, before sending", async () => {
    const result = await explorer.sendExplorerRequest(
      draft("POST /v2/checkout/orders", { body: JSON.stringify({}) }),
    );

    expect(result.success).toBe(false);
    expect(result.violations).toBeDefined();
    expect(result.violations?.map((one) => one.field)).toContain(
      "/purchase_units",
    );
    expect(at(result.violations ?? [], 0)).toMatchObject({
      location: "body",
      issue: "MISSING_REQUIRED_PARAMETER",
    });
    expect(result.error).toContain("was not sent");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // The gap the published rules leave: `walk` in
  // lib/emulator/openapi/schema.ts counts `""` as PRESENT, and Webhooks
  // Management's `url` carries no `minLength`, `pattern` or `enum`, so the
  // draft the form seeds for this operation used to reach the target blank
  // and be refused THERE. The page promises the opposite.
  it("refuses a required field left blank, naming it, before sending", async () => {
    const result = await explorer.sendExplorerRequest(
      draft("POST /v1/notifications/webhooks", {
        body: JSON.stringify({
          url: "",
          event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }],
        }),
      }),
    );

    expect(result.success).toBe(false);
    expect(result.violations).toEqual([
      {
        field: "/url",
        location: "body",
        issue: "MISSING_REQUIRED_PARAMETER",
        description:
          "A required field was left blank. Type a value and send again.",
      },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // A blank is only refused where the document says the field is required.
  // `event_types[].name` is required and filled in; `url` is the one blank,
  // and an optional field left blank is a field the developer did not use.
  it("sends a draft whose blanks are all optional", async () => {
    const result = await explorer.sendExplorerRequest(
      draft("POST /v1/notifications/webhooks", {
        body: JSON.stringify({
          url: "https://example.com/hooks",
          event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED", description: "" }],
        }),
      }),
    );

    expect(result.success).toBe(true);
    expect(result.violations).toBeUndefined();
  });

  // `requestBody.required` is in the catalog, and this is the one `required`
  // the gate used to leave to the round trip: an emptied textarea sent
  // `POST /v2/checkout/orders` with no body and no Content-Type.
  it("refuses a required body the draft does not carry", async () => {
    const result = await explorer.sendExplorerRequest(
      draft("POST /v2/checkout/orders", { body: "   " }),
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("requires a JSON body");
    expect(result.error).toContain("send again");
    expect(result.violations).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("names a bad query value with the issue PayPal names it with", async () => {
    const result = await explorer.sendExplorerRequest(
      draft("GET /v1/catalogs/products", {
        queryParams: { page_size: "abc" },
      }),
    );

    expect(result.success).toBe(false);
    expect(at(result.violations ?? [], 0)).toMatchObject({
      field: "page_size",
      location: "query",
      issue: "INVALID_PARAMETER_SYNTAX",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a body that is not JSON, quoting the parser", async () => {
    const result = await explorer.sendExplorerRequest(
      draft("POST /v2/checkout/orders", { body: "{oops" }),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("not valid JSON");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a body over the parse ceiling, naming the limit", async () => {
    const result = await explorer.sendExplorerRequest(
      draft("POST /v2/checkout/orders", {
        body: JSON.stringify({ note: "x".repeat(100_001) }),
      }),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("100,000");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Orders v2 declares `id: ^[A-Z0-9]+$` and the emulator mints `ORD-4KJ2M9`.
  // Enforcing the published pattern would make "show me this order"
  // unreachable offline, which is why the gate relaxes parameter rules the
  // way the emulator's own slices do.
  it("accepts an id the emulator minted, against PayPal's stricter pattern", async () => {
    const result = await explorer.sendExplorerRequest(
      draft("GET /v2/checkout/orders/{id}", {
        pathParams: { id: "ORD-4KJ2M9" },
      }),
    );
    expect(result.success).toBe(true);
    expect(result.violations).toBeUndefined();
    expect(sent().url).toBe(
      `http://${LOCAL_HOST}/api/paypal/v2/checkout/orders/ORD-4KJ2M9`,
    );
  });

  // The relaxation is patterns and widths only. A parameter the document
  // types `integer` still refuses a word, which is the class of mistake a
  // round trip would only report as a generic 400.
  it("still refuses a query value the document's type rules out", async () => {
    const result = await explorer.sendExplorerRequest(
      draft("GET /v1/catalogs/products", { queryParams: { page_size: "abc" } }),
    );
    expect(result.success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses an operation PayPal publishes only as multipart", async () => {
    const result = await explorer.sendExplorerRequest(
      draft("POST /v1/customer/disputes/{id}/accept-claim", {
        pathParams: { id: "PP-D-1" },
      }),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("multipart/form-data");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a path value that would address a different endpoint", async () => {
    const result = await explorer.sendExplorerRequest(
      draft("GET /v2/checkout/orders/{id}", {
        pathParams: { id: "ORD-1/../../v1/oauth2/token" },
      }),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("slash");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses an operation nothing published", async () => {
    const result = await explorer.sendExplorerRequest(draft("POST /nope"));
    expect(result.success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports a rejection from the target as data, not as its own failure", async () => {
    reply(
      422,
      JSON.stringify({ name: "UNPROCESSABLE_ENTITY", debug_id: "abc123" }),
      { "paypal-debug-id": "abc123" },
    );
    const result = await explorer.sendExplorerRequest(
      draft("POST /v2/checkout/orders", {
        body: JSON.stringify({
          intent: "CAPTURE",
          purchase_units: [{ amount: { currency_code: "USD", value: "1.00" } }],
        }),
      }),
    );
    expect(result.success).toBe(true);
    expect(result.status).toBe(422);
    expect(result.debugId).toBe("abc123");
  });

  it("redacts the answer before the pane shows it", async () => {
    reply(
      200,
      JSON.stringify({
        payment_source: { card: { number: "4111111111111111" } },
      }),
    );
    const result = await explorer.sendExplorerRequest(
      draft("GET /v2/checkout/orders/{id}", { pathParams: { id: "ORD-1" } }),
    );
    expect(result.success).toBe(true);
    expect(result.responseBody).not.toContain("4111111111111111");
  });

  it("truncates an answer too long to read, and says so", async () => {
    reply(200, JSON.stringify({ note: "x".repeat(30_000) }));
    const result = await explorer.sendExplorerRequest(
      draft("GET /v2/checkout/orders/{id}", { pathParams: { id: "ORD-1" } }),
    );
    expect(result.responseBody?.endsWith("… [truncated]")).toBe(true);
    expect(result.responseBody?.length).toBe(20_000 + "… [truncated]".length);
  });

  // undici says `fetch failed` and nothing else. The hop that failed is
  // loopback to PayPal Emulator's own proxy, so the answer names the host it tried and
  // the one thing the developer can do about it.
  it("says what to do when it cannot reach its own proxy", async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (String(input).includes("/v1/oauth2/token")) {
        return new Response(
          JSON.stringify({ access_token: "test-token", expires_in: 32000 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("fetch failed");
    });
    const result = await explorer.sendExplorerRequest(
      draft("GET /v2/checkout/orders/{id}", { pathParams: { id: "ORD-1" } }),
    );
    expect(result).toEqual({
      success: false,
      error:
        `PayPal Emulator could not reach its own proxy on ${LOCAL_HOST}: fetch ` +
        "failed. Check that the dev server is still running and send again.",
    });
  });

  // The mint runs BEFORE the proxy hop, and offline it dials PayPal Emulator's own
  // loopback (lib/env.ts:88-90), so a stopped dev server fails here and the
  // developer used to read undici's `fetch failed` wrapped in an internal
  // about an OAuth path (#414). What is pinned is PayPal Emulator's sentence.
  it("says what to check when its own emulator does not answer the mint", async () => {
    // Fake timers keep this off ~900ms of real retry backoff, and the dropped
    // cause is silenced and asserted (the log gets the detail); afterEach
    // restores the timers and the spy even if an assertion throws.
    vi.useFakeTimers();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    clearPayPalToken();
    fetchMock.mockImplementation(async () => {
      throw new TypeError("fetch failed");
    });
    const pending = explorer.sendExplorerRequest(
      draft("GET /v2/checkout/orders/{id}", { pathParams: { id: "ORD-1" } }),
    );
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result).toEqual({
      success: false,
      error:
        "PayPal Emulator could not mint a token for the request: its own emulator " +
        `on ${LOCAL_HOST} did not answer. Check that the dev server is ` +
        "still running and send again.",
    });
    expect(logged).toHaveBeenCalled();
  });

  // The boundary either side of that: a mint that WAS answered and refused
  // is not an unreachable origin, so it keeps PayPal's own words and gains
  // no advice about a dev server that is plainly running.
  it("keeps the refusal when the mint was answered rather than missed", async () => {
    clearPayPalToken();
    fetchMock.mockImplementation(async (input: string) => {
      if (String(input).includes("/v1/oauth2/token")) {
        return new Response(JSON.stringify({ error: "invalid_client" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("the request reached the proxy without a token");
    });
    const result = await explorer.sendExplorerRequest(
      draft("GET /v2/checkout/orders/{id}", { pathParams: { id: "ORD-1" } }),
    );
    expect(result.error).toContain("Could not mint a token for the request:");
    expect(result.error).toContain("401");
    expect(result.error).not.toContain("dev server");
  });

  it("refuses a cross-origin call rather than sending it", async () => {
    requestHeaders.host = "paypal-emulator.example.com";
    await expect(
      explorer.sendExplorerRequest(draft("POST /v2/checkout/orders")),
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("an Explorer send, recorded by the real proxy (#1052)", () => {
  it("is logged as the Explorer's and never counted as the developer's app", async () => {
    // The loopback hop reaches the real recording proxy route, and only its
    // forward to the emulator is answered by a stub. So the header the action
    // sets, the column the proxy stores and the readers that mean "your app"
    // are all the real ones, end to end.
    const route = await import("@/app/api/paypal/[...path]/route");
    fetchMock.mockImplementation(
      async (input: string, init: RequestInit | undefined) => {
        const url = String(input);
        if (url.includes("/v1/oauth2/token")) {
          return new Response(
            JSON.stringify({ access_token: "test-token", expires_in: 32000 }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.startsWith(`http://${LOCAL_HOST}/api/paypal/`)) {
          // Addressed to localhost, as the real loopback hop is, so the
          // proxy's Host gate lets it through.
          const { method = "GET", ...rest } = init ?? {};
          const { pathname, search } = new URL(url);
          return route.GET(
            loopbackRequest(`${pathname}${search}`, method, rest),
          );
        }
        return new Response(JSON.stringify({ products: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    const result = await explorer.sendExplorerRequest(
      draft("GET /v1/catalogs/products"),
    );
    expect(result).toMatchObject({ success: true, status: 200 });

    const { getApiLogs, hasDeveloperProxyCall } =
      await import("@/lib/api-log-store");
    const recorded = (await getApiLogs(50)).filter((log) =>
      log.path.startsWith("/v1/catalogs/products"),
    );
    expect(recorded.map((log) => log.origin)).toEqual(["explorer"]);

    // Connect your app stays unticked, and Health's API card is empty.
    expect(await hasDeveloperProxyCall()).toBe(false);
    const { readFirstSessionFacts } = await import("@/lib/first-session");
    expect((await readFirstSessionFacts()).developerCall).toBe(false);
    const { getHealthHistory } = await import("@/lib/health-history-store");
    const { metrics } = await getHealthHistory("1h");
    expect(metrics.api.current).toEqual({});
    expect(metrics["api-latency"].current).toEqual({});
  });
});
