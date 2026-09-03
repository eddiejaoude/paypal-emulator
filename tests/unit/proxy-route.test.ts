import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import type * as DbModule from "@/lib/db";
import type * as EnvModule from "@/lib/env";
import { POST } from "@/app/api/paypal/[...path]/route";

/**
 * The recording proxy (app/api/paypal/[...path]/route.ts) against a stubbed
 * target and a stubbed database, so the four things that cannot be seen from
 * e2e can be asserted directly: the live gate's exemptions (live is not
 * reachable from the offline test server), what actually lands in the
 * api_logs row, that binary bodies cross unmangled, and the upstream deadline.
 */

const hoisted = vi.hoisted(() => ({
  /** Statements addApiLog handed the (fake) database. */
  executed: [] as { sql: string; args: unknown[] }[],
  /** Whether assertLiveMutationAllowed refuses — i.e. live, no opt-in. */
  liveGateClosed: true,
}));

vi.mock("@/lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()),
  getDb: async () => ({
    execute: async (statement: string | { sql: string; args: unknown[] }) => {
      if (typeof statement !== "string") hoisted.executed.push(statement);
      return { rows: [] };
    },
  }),
}));

vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof EnvModule>()),
  isOffline: async () => false,
  getEnvironment: () => "live",
  getApiBase: async () => "https://api-m.paypal.com",
  assertLiveMutationAllowed: async (method: string) => {
    if (hoisted.liveGateClosed && method !== "GET") {
      throw new Error("Live mutations are disabled");
    }
  },
}));

/** Positional args of the api_logs INSERT, in column order. */
const REQUEST_BODY_ARG = 8;
const RESPONSE_BODY_ARG = 9;

function storedLog(): { requestBody: string; responseBody: string } {
  const insert = hoisted.executed.find((statement) =>
    statement.sql.includes("INSERT OR REPLACE INTO api_logs"),
  );
  if (!insert) throw new Error("nothing was recorded");
  return {
    requestBody: String(insert.args[REQUEST_BODY_ARG]),
    responseBody: String(insert.args[RESPONSE_BODY_ARG]),
  };
}

function proxyRequest(path: string, init: RequestInit = {}): Request {
  return new Request(`http://localhost:2999/api/paypal/${path}`, {
    method: "POST",
    ...init,
  });
}

let fetchMock: Mock;

beforeEach(() => {
  hoisted.executed.length = 0;
  hoisted.liveGateClosed = true;
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("live-mode gate", () => {
  it("lets verify-webhook-signature through — it is on the shared exempt list", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ verification_status: "SUCCESS" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await POST(
      proxyRequest("v1/notifications/verify-webhook-signature", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transmission_id: "8b2fd090-real-paypal" }),
      }),
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "https://api-m.paypal.com/v1/notifications/verify-webhook-signature",
    );
  });

  it("lets the OAuth exchange through", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ token_type: "Bearer" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await POST(
      proxyRequest("v1/oauth2/token", {
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=client_credentials",
      }),
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still blocks an ordinary mutation", async () => {
    const res = await POST(
      proxyRequest("v2/checkout/orders", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intent: "CAPTURE" }),
      }),
    );

    expect(res.status).toBe(403);
    expect(((await res.json()) as { name: string }).name).toBe(
      "STUDIO_LIVE_MUTATIONS_DISABLED",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("what gets recorded", () => {
  it("stores a token exchange with the credentials masked, and answers with the real ones", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: "A21AAJ-live-bearer-token",
          token_type: "Bearer",
          expires_in: 32400,
          scope: "https://uri.paypal.com/services/payments/payment",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const res = await POST(
      proxyRequest("v1/oauth2/token", {
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: "Basic Y2xpZW50OnNlY3JldA==",
        },
        body: "grant_type=client_credentials&client_secret=EL1tVxAjhT7c",
      }),
    );

    // The caller gets the real token — the proxy is transparent.
    expect(((await res.json()) as { access_token: string }).access_token).toBe(
      "A21AAJ-live-bearer-token",
    );

    const stored = storedLog();
    expect(stored.responseBody).not.toContain("A21AAJ-live-bearer-token");
    expect(stored.responseBody).toContain("••••••••");
    expect(stored.responseBody).toContain("32400");
    expect(stored.requestBody).not.toContain("EL1tVxAjhT7c");
    expect(stored.requestBody).toContain("grant_type=client_credentials");
  });

  it("forwards binary bodies untouched and logs a placeholder", async () => {
    // 0xff 0xfe is not valid UTF-8: a decode-then-re-encode round trip
    // would replace it, so byte equality proves the bytes were never decoded.
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]);
    fetchMock.mockResolvedValue(
      new Response(png, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );
    hoisted.liveGateClosed = false;

    const res = await POST(
      proxyRequest("v2/invoicing/invoices/INV-1/generate-qr-code", {
        headers: { "content-type": "image/png" },
        body: png,
      }),
    );

    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
    const forwarded = fetchMock.mock.calls[0]?.[1] as { body: ArrayBuffer };
    expect(new Uint8Array(forwarded.body)).toEqual(png);

    const stored = storedLog();
    expect(stored.requestBody).toBe("<binary image/png, 7 bytes>");
    expect(stored.responseBody).toBe("<binary image/png, 7 bytes>");
  });
});

describe("limits", () => {
  it("answers 413 for a request body over the cap", async () => {
    hoisted.liveGateClosed = false;

    const res = await POST(
      proxyRequest("v2/checkout/orders", {
        headers: { "content-type": "application/json" },
        body: "x".repeat(1_100_000),
      }),
    );

    expect(res.status).toBe(413);
    expect(((await res.json()) as { name: string }).name).toBe(
      "STUDIO_PAYLOAD_TOO_LARGE",
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(storedLog().requestBody).toContain("over the proxy limit");
  });

  it("puts a deadline on the target and surfaces it as a 502", async () => {
    fetchMock.mockRejectedValue(
      new DOMException(
        "The operation was aborted due to timeout",
        "TimeoutError",
      ),
    );
    hoisted.liveGateClosed = false;

    const res = await POST(
      proxyRequest("v2/checkout/orders", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ intent: "CAPTURE" }),
      }),
    );

    expect(res.status).toBe(502);
    const body = (await res.json()) as { name: string; message: string };
    expect(body.name).toBe("STUDIO_PROXY_ERROR");
    expect(body.message).toBe("Target did not answer within 30s");

    const signal = (fetchMock.mock.calls[0]?.[1] as { signal: AbortSignal })
      .signal;
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});
