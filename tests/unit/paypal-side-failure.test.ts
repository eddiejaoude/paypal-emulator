/**
 * `isPayPalSideFailure` (lib/paypal-http.ts): which thrown failures point a
 * developer at PayPal's sandbox status page (#1033). PayPal not answering
 * (network, timeout) and a 5xx do; the redirect fence, every 4xx, and a
 * refusal Studio already translated into its own sentence do not.
 */
import { describe, expect, it } from "vitest";
import { isPayPalSideFailure, PayPalApiError } from "@/lib/paypal-http";

const call = {
  method: "GET",
  path: "/v1/billing/plans",
  body: null,
  debugId: null,
} as const;

describe("isPayPalSideFailure", () => {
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
      "a refusal Studio translated (the Transaction Search 403)",
      new Error("PayPal refused Transaction Search for this app (403)"),
    ],
    ["a thrown value that is not an error", "fetch failed"],
    ["nothing at all", undefined],
  ])("boundary: is not PayPal's side for %s", (_, err) => {
    expect(isPayPalSideFailure(err)).toBe(false);
  });
});
