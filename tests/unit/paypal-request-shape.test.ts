/**
 * What `paypalRequest` puts on the wire: which credential header, which body
 * and content type, and when it invents an idempotency key.
 *
 * Three independent decisions sit in twenty lines (lib/paypal-http.ts:335-358)
 * and each one has a way of being silently wrong. A credential header that is
 * built but empty authenticates nothing and earns a 401 that reads like a
 * rotated secret. A body sent under the wrong content type is refused by
 * PayPal with a validation error about the payload rather than about the
 * header. A `rawJsonBody` that gets re-serialized on its way out still parses
 * to the same object and no longer verifies, because a webhook signature
 * covers the BYTES: `verifyWebhookSignature` (lib/paypal-api.ts) splices a
 * received body into a verification call, and `JSON.stringify(JSON.parse(…))`
 * reorders keys and rewrites `1.50` as `1.5`. And an idempotency key invented
 * where it should not be, or dropped where it should not be, is a duplicate
 * charge or an unfindable request row.
 *
 * All four are observable in the request the client made, so they are
 * asserted on the recorded call rather than through PayPal's answer.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { at } from "../support/at";
import {
  json,
  recordFetch,
  type RecordedCall,
} from "../support/fetch-recorder";

const env = vi.hoisted(() => ({
  API_BASE: "https://api-m.sandbox.paypal.com",
}));

/**
 * The base is an input to the join, not the subject here, so lib/env is
 * stubbed the way the base-fence suite stubs it rather than driven through a
 * persisted mode.
 */
vi.mock("@/lib/env", () => ({
  getApiBase: async () => env.API_BASE,
  isOffline: async () => false,
  getApprovalReturnUrls: () => ({
    returnUrl: "http://localhost:2999/approve",
    cancelUrl: "http://localhost:2999/approve?cancelled=1",
  }),
}));

import { paypalRequest, type PayPalRequestInit } from "@/lib/paypal-http";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Send one request against a peer that always answers 200, and record it. */
async function sent(
  path: string,
  init: PayPalRequestInit,
): Promise<RecordedCall> {
  const calls = recordFetch(() => json(200, {}), { base: env.API_BASE });
  await paypalRequest(path, init);
  return at(calls, 0);
}

describe("the credential header", () => {
  it.each([
    {
      boundary: "a bearer token is sent as Bearer",
      init: { token: "TOKEN-1" },
      expected: "Bearer TOKEN-1",
    },
    {
      boundary: "a basic pair is sent as Basic",
      init: { basicAuth: "Y2xpZW50OnNlY3JldA==" },
      expected: "Basic Y2xpZW50OnNlY3JldA==",
    },
    {
      // The token exchange is the only caller that sends a pair, and it is
      // reached from paths that may still be holding a bearer. The pair wins,
      // so an exchange can never go out authenticated as the token it is
      // there to replace.
      boundary: "a basic pair beats a bearer when both are given",
      init: { basicAuth: "Y2xpZW50OnNlY3JldA==", token: "TOKEN-1" },
      expected: "Basic Y2xpZW50OnNlY3JldA==",
    },
  ])("$boundary", async ({ init, expected }) => {
    const call = await sent("/v1/billing/plans", init);

    expect(call.headers.Authorization).toBe(expected);
  });

  it("sends no Authorization header at all when there is no credential", async () => {
    // Not an empty one: `Bearer undefined` is a header PayPal answers 401 to,
    // and the 401 path then spends a token exchange proving a credential that
    // was never the problem.
    const call = await sent("/v1/billing/plans", {});

    expect(Object.keys(call.headers)).not.toContain("Authorization");
  });
});

describe("the body and the content type it is sent under", () => {
  it("serializes jsonBody as application/json", async () => {
    const call = await sent("/v2/checkout/orders", {
      method: "POST",
      token: "TOKEN-1",
      jsonBody: { intent: "CAPTURE" },
    });

    expect(call.headers["Content-Type"]).toBe("application/json");
    expect(call.body).toBe('{"intent":"CAPTURE"}');
  });

  it("sends rawJsonBody byte for byte, so a signed body still verifies", async () => {
    // Key order and `1.50` are the two things a round trip through
    // JSON.parse/JSON.stringify would change, and both are inside the bytes a
    // PayPal transmission signature covers.
    const received = '{"event_type":"CHECKOUT.ORDER.APPROVED","amount":1.50}';

    const call = await sent("/v1/notifications/verify-webhook-signature", {
      method: "POST",
      token: "TOKEN-1",
      rawJsonBody: received,
    });

    expect(call.body).toBe(received);
    expect(call.headers["Content-Type"]).toBe("application/json");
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

  it("sends formBody as x-www-form-urlencoded, which the token exchange needs", async () => {
    const call = await sent("/v1/oauth2/token", {
      method: "POST",
      basicAuth: "Y2xpZW50OnNlY3JldA==",
      formBody: "grant_type=client_credentials",
    });

    expect(call.headers["Content-Type"]).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(call.body).toBe("grant_type=client_credentials");
  });

  it("sends no body and no content type for a read", async () => {
    const call = await sent("/v1/billing/plans", { token: "TOKEN-1" });

    expect(call.body).toBeUndefined();
    expect(Object.keys(call.headers)).not.toContain("Content-Type");
  });
});

describe("the PayPal-Request-Id idempotency key", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  it("is invented for a POST that did not carry one", async () => {
    const call = await sent("/v2/checkout/orders", {
      method: "POST",
      token: "TOKEN-1",
      jsonBody: {},
    });

    expect(call.headers["PayPal-Request-Id"]).toMatch(UUID);
  });

  it("is never invented for a read, so no request row claims an id it has not got", async () => {
    const call = await sent("/v1/billing/plans", { token: "TOKEN-1" });

    expect(Object.keys(call.headers)).not.toContain("PayPal-Request-Id");
  });

  it.each([
    { boundary: "a supplied key is sent unchanged on a POST", method: "POST" },
    {
      // The generation rule is keyed on POST; the CARRYING rule is not. A
      // caller that passes a key has already decided the call is a replay of
      // one it made before, whatever the verb.
      boundary: "a supplied key survives a method that generates none",
      method: "PATCH",
    },
  ] as const)("$boundary", async ({ method }) => {
    const call = await sent("/v2/checkout/orders/ORD-1", {
      method,
      token: "TOKEN-1",
      requestId: "replay-of-ORD-1",
      jsonBody: {},
    });

    expect(call.headers["PayPal-Request-Id"]).toBe("replay-of-ORD-1");
  });
});
