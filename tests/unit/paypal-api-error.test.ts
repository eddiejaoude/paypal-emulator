/**
 * What a failed PayPal call SAYS, and what a caller can read off the error.
 *
 * `PayPalApiError`'s message is the sentence a developer meets when a call
 * fails: on the Explorer's answer, in a Server Action's failure copy, and in
 * the terminal. `rawBody()` is the body itself, which
 * `app/actions/credentials.ts` stores on the credential-test outcome for the
 * API log and the error explainer, so an answer with no body has to read as
 * nothing rather than as the word `null`. (The sync refusals in
 * `lib/paypal-api.ts` used to append it to their copy; since #826 they log it
 * under a reference instead.)
 *
 * Both are chains of conditionals (lib/paypal-http.ts:94-105 and 117-120) over
 * inputs PayPal Emulator does not choose: PayPal answers JSON, a proxy in front of it
 * answers HTML, a 202 or a refused connection answers nothing at all, and
 * only some answers carry a debug id. Each arm is a different sentence, and
 * the arms with no test are the ones that read wrong — a status slot saying
 * `null`, or a colon with nothing after it.
 *
 * The class is constructed directly rather than driven through
 * `paypalRequest`: it is exported, thrown from four sites in the transport
 * and re-thrown by callers, and the boundaries below belong to the
 * constructor. Reaching each through a stubbed network would exercise the
 * throw site instead and say nothing more about the composition.
 */
import { describe, expect, it } from "vitest";

import { isPayPalSideFailure, PayPalApiError } from "@/lib/paypal-http";

describe("the sentence a failed call carries", () => {
  it.each([
    {
      boundary: "a detail wins over the body it would otherwise derive",
      error: new PayPalApiError({
        method: "POST",
        path: "/v2/checkout/orders",
        status: 200,
        body: { id: "ORD-1" },
        debugId: null,
        detail: "unexpected response shape: no id",
      }),
      expected:
        "PayPal POST /v2/checkout/orders failed (200): " +
        "unexpected response shape: no id",
    },
    {
      // The `??` boundary. An empty detail is still a detail: promoting the
      // body into the sentence behind the caller's back (what `||` would do)
      // is how a shape complaint turns into a dump of the payload it is
      // complaining about.
      boundary: "an empty detail is a detail, and the body stays out of it",
      error: new PayPalApiError({
        method: "POST",
        path: "/v2/checkout/orders",
        status: 422,
        body: { name: "UNPROCESSABLE_ENTITY" },
        debugId: null,
        detail: "",
      }),
      expected: "PayPal POST /v2/checkout/orders failed (422)",
    },
    {
      // What a proxy or a load balancer in front of PayPal answers with.
      boundary: "a body that is not JSON is quoted as the peer sent it",
      error: new PayPalApiError({
        method: "GET",
        path: "/v1/billing/plans",
        status: 502,
        body: "<html>502 Bad Gateway</html>",
        debugId: null,
      }),
      expected:
        "PayPal GET /v1/billing/plans failed (502): <html>502 Bad Gateway</html>",
    },
    {
      boundary: "a JSON body is serialized into the sentence",
      error: new PayPalApiError({
        method: "GET",
        path: "/v1/billing/plans",
        status: 400,
        body: { name: "INVALID_REQUEST" },
        debugId: null,
      }),
      expected:
        'PayPal GET /v1/billing/plans failed (400): {"name":"INVALID_REQUEST"}',
    },
    {
      // A 204 and a refused connection both arrive here with nothing to say.
      boundary: "no body and no detail leaves no dangling colon",
      error: new PayPalApiError({
        method: "DELETE",
        path: "/v1/billing/plans/P-1",
        status: 404,
        body: null,
        debugId: null,
      }),
      expected: "PayPal DELETE /v1/billing/plans/P-1 failed (404)",
    },
    {
      boundary: "a null status reads as network, never as null",
      error: new PayPalApiError({
        method: "POST",
        path: "/v1/oauth2/token",
        status: null,
        reason: "network",
        body: null,
        debugId: null,
        detail: "fetch failed",
      }),
      expected: "PayPal POST /v1/oauth2/token failed (network): fetch failed",
    },
    {
      // The id PayPal's support asks for first. It is appended, never
      // substituted for the reason the call failed.
      boundary: "a debug id is appended after the reason, not instead of it",
      error: new PayPalApiError({
        method: "POST",
        path: "/v2/checkout/orders",
        status: 400,
        body: { name: "INVALID_REQUEST" },
        debugId: "SANDBOX-e4f1",
      }),
      expected:
        "PayPal POST /v2/checkout/orders failed (400): " +
        '{"name":"INVALID_REQUEST"} [debug id: SANDBOX-e4f1]',
    },
  ])("$boundary", ({ error, expected }) => {
    expect(error.message).toBe(expected);
  });
});

describe("rawBody(), the body the credential test stores and explains", () => {
  it.each([
    {
      boundary: "a text body is handed back as it arrived",
      body: "<html>502 Bad Gateway</html>",
      expected: "<html>502 Bad Gateway</html>",
    },
    {
      boundary: "a JSON body is serialized",
      body: { name: "INVALID_REQUEST", details: [{ issue: "MISSING" }] },
      expected: '{"name":"INVALID_REQUEST","details":[{"issue":"MISSING"}]}',
    },
    {
      // `null` is what JSON.stringify would hand the API log and the error
      // explainer for an empty answer.
      boundary: "an absent body is empty, not the word null",
      body: null,
      expected: "",
    },
  ])("$boundary", ({ body, expected }) => {
    const error = new PayPalApiError({
      method: "GET",
      path: "/v1/billing/plans",
      status: 500,
      body,
      debugId: null,
    });

    expect(error.rawBody()).toBe(expected);
  });
});

/**
 * Which thrown failures point a developer at PayPal's sandbox status page
 * (#1033): PayPal not answering (network, timeout) and a 5xx do; the
 * redirect fence, every 4xx, and anything that is not a PayPalApiError do
 * not. The real Transaction Search 403 path is held by sync-actions.test.ts.
 */
describe("isPayPalSideFailure, whether PayPal's side failed", () => {
  const call = {
    method: "GET",
    path: "/v1/billing/plans",
    body: null,
    debugId: null,
  } as const;

  it.each([
    [
      "no answer (network)",
      new PayPalApiError({ ...call, status: null, reason: "network" }),
    ],
    [
      "no answer (timeout)",
      new PayPalApiError({ ...call, status: null, reason: "timeout" }),
    ],
    ["a 500", new PayPalApiError({ ...call, status: 500 })],
    ["a 502", new PayPalApiError({ ...call, status: 502 })],
    ["a 503", new PayPalApiError({ ...call, status: 503 })],
  ])("is PayPal's side for %s", (_, err) => {
    expect(isPayPalSideFailure(err)).toBe(true);
  });

  it.each([
    [
      "the redirect fence, which names something other than PayPal",
      new PayPalApiError({ ...call, status: null, reason: "redirect" }),
    ],
    [
      "a 499, one below the 5xx range",
      new PayPalApiError({ ...call, status: 499 }),
    ],
    ["a 422", new PayPalApiError({ ...call, status: 422 })],
    ["a 403", new PayPalApiError({ ...call, status: 403 })],
    [
      "a plain Error, how a refusal PayPal Emulator translated arrives",
      new Error(
        "PayPal refused the call, so PayPal Emulator could not read it.",
      ),
    ],
    ["a thrown value that is not an error", "fetch failed"],
    ["nothing at all", undefined],
  ])("boundary: is not PayPal's side for %s", (_, err) => {
    expect(isPayPalSideFailure(err)).toBe(false);
  });
});
