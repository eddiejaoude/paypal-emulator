/**
 * Where `paypalRequest` reads PayPal's correlation id from (#852).
 *
 * The header first, because PayPal returns `Paypal-Debug-Id` on its API
 * answers and the emulator now does too. The error envelope's `debug_id`
 * when the header is missing, so a peer that drops the header (a proxy that
 * forwards only some headers) still yields the id PayPal Emulator's error
 * copy quotes as "[debug id: ...]". Null when neither carries one, rather
 * than an id made up on the client.
 *
 * Driven through the transport with a stubbed `fetch`, because the read
 * happens at the throw site and the success return, not in the constructor
 * (tests/unit/paypal-api-error.test.ts pins the sentence itself).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { json, recordFetch } from "../support/fetch-recorder";

vi.mock("@/lib/env", () => ({
  getApiBase: async () => "https://api-m.sandbox.paypal.com",
  isOffline: async () => false,
  getApprovalReturnUrls: () => ({
    returnUrl: "http://localhost:2999/approve",
    cancelUrl: "http://localhost:2999/approve?cancelled=1",
  }),
}));

import { paypalRequest, PayPalApiError } from "@/lib/paypal-http";
import { tempDataDir } from "../support/temp-data-dir";

// The client asks state.json whether the sandbox snapshot is on (#292)
// before every request, so it needs a data dir to ask.
tempDataDir("paypal-http-debug-id");

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The PayPalApiError a 422 with this body and these headers throws. */
async function refusal(
  body: unknown,
  headers: Record<string, string> = {},
): Promise<PayPalApiError> {
  recordFetch(() => json(422, body, headers));
  const failure = await paypalRequest("/v2/checkout/orders/ORD-1", {
    retries: 0,
  }).catch((err: unknown) => err);
  expect(failure).toBeInstanceOf(PayPalApiError);
  return failure as PayPalApiError;
}

describe("PayPalApiError.debugId", () => {
  it("is the paypal-debug-id header, and the message quotes it", async () => {
    const error = await refusal(
      { name: "UNPROCESSABLE_ENTITY", debug_id: "from-header-too" },
      { "Paypal-Debug-Id": "from-header-too" },
    );

    expect(error.debugId).toBe("from-header-too");
    expect(error.message).toContain("[debug id: from-header-too]");
  });

  it("prefers the header when the two disagree", async () => {
    const error = await refusal(
      { name: "UNPROCESSABLE_ENTITY", debug_id: "from-body" },
      { "paypal-debug-id": "from-header" },
    );

    expect(error.debugId).toBe("from-header");
  });

  it("falls back to the body's debug_id when the header is missing", async () => {
    const error = await refusal({
      name: "UNPROCESSABLE_ENTITY",
      debug_id: "mock-BODYONLY",
    });

    expect(error.debugId).toBe("mock-BODYONLY");
    expect(error.message).toContain("[debug id: mock-BODYONLY]");
  });

  it("is null when neither the header nor the body carries one", async () => {
    const error = await refusal({ error: "invalid_client" });

    expect(error.debugId).toBeNull();
    expect(error.message).not.toContain("[debug id:");
  });
});

describe("PayPalResponse.debugId", () => {
  it("is the header on a success, whose body has no debug_id", async () => {
    recordFetch(() =>
      json(200, { id: "ORD-1" }, { "paypal-debug-id": "f00d2xx" }),
    );

    const answer = await paypalRequest("/v2/checkout/orders/ORD-1");

    expect(answer.debugId).toBe("f00d2xx");
  });
});

// A write is recorded as one API Requests row (#1239, #1318). The row's debug
// id is read at the same point the error's is, so it gets the same body
// fallback: reading it after the answer was recorded is what a merge with
// #1318 would have broken (a TDZ throw on every recorded call).
describe("the recorded row's debugId", () => {
  /** The newest row for `path`, after one recorded POST answered by `reply`. */
  async function recordedRow(path: string, reply: () => Response) {
    recordFetch(reply);
    await paypalRequest(path, {
      method: "POST",
      jsonBody: {},
      retries: 0,
    }).catch(() => undefined);
    const { getApiLogs } = await import("@/lib/api-log-store");
    return (await getApiLogs(20)).find((row) => row.path === path);
  }

  it("falls back to the body's debug_id when the header is missing", async () => {
    const row = await recordedRow("/v2/checkout/orders/ORD-REC/capture", () =>
      json(422, { name: "UNPROCESSABLE_ENTITY", debug_id: "mock-ROWBODY" }),
    );

    expect(row?.status).toBe(422);
    expect(row?.debugId).toBe("mock-ROWBODY");
  });

  it("is the header on a recorded success", async () => {
    const row = await recordedRow("/v2/checkout/orders", () =>
      json(201, { id: "ORD-REC" }, { "paypal-debug-id": "f00drow" }),
    );

    expect(row?.status).toBe(201);
    expect(row?.debugId).toBe("f00drow");
  });
});
