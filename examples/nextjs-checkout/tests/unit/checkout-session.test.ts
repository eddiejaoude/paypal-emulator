import { describe, expect, it } from "vitest";

import {
  CHECKOUT_SESSION_MAX_AGE_SECONDS,
  checkoutSessionCookie,
  checkoutSessionMatches,
} from "../../src/lib/checkout-session";

describe("checkout session cookie", () => {
  const issuedAtMs = 1_800_000;

  it("matches its order before expiry", () => {
    const cookie = checkoutSessionCookie("ORDER-1", issuedAtMs);

    expect(checkoutSessionMatches(cookie, "ORDER-1", issuedAtMs + 1)).toBe(
      true,
    );
    expect(checkoutSessionMatches(cookie, "ORDER-2", issuedAtMs + 1)).toBe(
      false,
    );
  });

  it("rejects tampering and the exact expiry boundary", () => {
    const cookie = checkoutSessionCookie("ORDER-1", issuedAtMs);
    const [payload, signature] = cookie.split(".");

    expect(
      checkoutSessionMatches(
        `${payload}A.${signature}`,
        "ORDER-1",
        issuedAtMs + 1,
      ),
    ).toBe(false);
    expect(
      checkoutSessionMatches(
        cookie,
        "ORDER-1",
        issuedAtMs + CHECKOUT_SESSION_MAX_AGE_SECONDS * 1_000,
      ),
    ).toBe(false);
  });
});
