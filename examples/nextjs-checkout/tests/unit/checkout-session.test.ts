import { describe, expect, it } from "vitest";

import {
  CHECKOUT_SESSION_MAX_AGE_SECONDS,
  checkoutSessionCookie,
  checkoutSessionTarget,
} from "../../src/lib/checkout-session";

describe("checkout session cookie", () => {
  const issuedAtMs = 1_800_000;

  it("returns the target of its own order before expiry", () => {
    const paypalEmulator = checkoutSessionCookie(
      "ORDER-1",
      "paypalEmulator",
      issuedAtMs,
    );
    const sandbox = checkoutSessionCookie("ORDER-2", "sandbox", issuedAtMs);

    expect(
      checkoutSessionTarget(paypalEmulator, "ORDER-1", issuedAtMs + 1),
    ).toBe("paypalEmulator");
    // The order carries the target, so a capture cannot be sent to the API
    // that never created it.
    expect(checkoutSessionTarget(sandbox, "ORDER-2", issuedAtMs + 1)).toBe(
      "sandbox",
    );
    expect(
      checkoutSessionTarget(paypalEmulator, "ORDER-2", issuedAtMs + 1),
    ).toBeNull();
    expect(
      checkoutSessionTarget(undefined, "ORDER-1", issuedAtMs + 1),
    ).toBeNull();
  });

  it("rejects tampering and the exact expiry boundary", () => {
    const cookie = checkoutSessionCookie(
      "ORDER-1",
      "paypalEmulator",
      issuedAtMs,
    );
    const [payload, signature] = cookie.split(".");

    expect(
      checkoutSessionTarget(
        `${payload}A.${signature}`,
        "ORDER-1",
        issuedAtMs + 1,
      ),
    ).toBeNull();
    expect(
      checkoutSessionTarget(
        cookie,
        "ORDER-1",
        issuedAtMs + CHECKOUT_SESSION_MAX_AGE_SECONDS * 1_000,
      ),
    ).toBeNull();
  });
});
