/**
 * What the contract suite may print.
 *
 * The suite's whole output — an assertion failure, a drift diff, the CI
 * artifact — is built from real PayPal responses, so these tests plant
 * real-shaped secrets and payer data in the places a PayPal payload carries
 * them and assert the printed bytes contain none of them.
 *
 * The sentinels are unique, so a failure names exactly which field got
 * through. The rules themselves are Studio's (lib/redact.ts by key,
 * lib/scrub.ts by shape) and have their own tests; what is pinned here is that
 * the contract suite's printing path runs BOTH of them.
 */
import { describe, expect, it } from "vitest";
import {
  redactBody,
  redactHeaders,
  redactValue,
} from "../contract/support/redact";

const ACCESS_TOKEN =
  "A21AAJ00CONTRACTSUITEtoken00000000000000000000000000000000000";
const CLIENT_SECRET = "ELtVxCONTRACTSUITEsecret0000000000000000000000000000";
const CARD = "4111111111111111";
const PAYER_EMAIL = "jane.doe@buyer.example.com";
const PAYER_PHONE = "+44 7700 900123";

describe("redactBody", () => {
  it("masks the OAuth token response by allow-list", () => {
    const printed = redactBody("/v1/oauth2/token", {
      scope: "https://uri.paypal.com/services/payments/payment",
      access_token: ACCESS_TOKEN,
      token_type: "Bearer",
      expires_in: 32400,
      // A field PayPal adds tomorrow must be masked by DEFAULT, which is what
      // the token response's allow-list buys.
      some_future_credential: ACCESS_TOKEN,
    });
    expect(printed).not.toContain(ACCESS_TOKEN);
    // The fields a reader needs survive.
    expect(printed).toContain("Bearer");
    expect(printed).toContain("32400");
  });

  it("masks credentials and payer identity in an order body", () => {
    const printed = redactBody("/v2/checkout/orders", {
      id: "1AB23456CD789012E",
      status: "CREATED",
      payment_source: {
        card: { number: CARD, security_code: "737", expiry: "2032-01" },
      },
      payer: {
        email_address: PAYER_EMAIL,
        name: { given_name: "Jane", surname: "Doe" },
        phone: { phone_number: { national_number: PAYER_PHONE } },
        address: {
          address_line_1: "221B Baker Street",
          postal_code: "NW1 6XE",
        },
      },
      client_secret: CLIENT_SECRET,
    });

    for (const sentinel of [
      CARD,
      CLIENT_SECRET,
      PAYER_EMAIL,
      "221B Baker Street",
      "737",
    ]) {
      expect(printed, `leaked ${sentinel}`).not.toContain(sentinel);
    }
    // The identifiers the diff exists to show are untouched.
    expect(printed).toContain("1AB23456CD789012E");
    expect(printed).toContain("CREATED");
  });

  it("survives a body PayPal sent as text rather than JSON", () => {
    const printed = redactBody(
      "/v2/checkout/orders",
      `<html>Authorization: Bearer ${ACCESS_TOKEN}</html>`,
    );
    expect(printed).not.toContain(ACCESS_TOKEN);
  });

  it("is safe to run over its own output", () => {
    // Gate 2 replaces a `"key": "value"` pair wholesale, so its output is no
    // longer JSON — which is exactly the input a second pass has to survive
    // (a CI artifact re-printed, a diff pasted into an issue).
    const once = redactBody("/v1/oauth2/token", { access_token: ACCESS_TOKEN });
    expect(once).not.toContain(ACCESS_TOKEN);
    expect(redactBody("/v1/oauth2/token", once)).toBe(once);
  });
});

describe("redactValue", () => {
  it("leaves the short values a diff is made of alone", () => {
    expect(redactValue("VALIDATION_ERROR")).toBe("VALIDATION_ERROR");
    expect(redactValue("approve GET")).toBe("approve GET");
    expect(redactValue(404)).toBe("404");
  });

  it("names an absent value rather than printing undefined", () => {
    expect(redactValue(undefined)).toBe("(absent)");
  });

  it("removes a token or an email that reached a diff line", () => {
    expect(redactValue(ACCESS_TOKEN)).not.toContain(ACCESS_TOKEN);
    expect(redactValue(`payer ${PAYER_EMAIL}`)).not.toContain(PAYER_EMAIL);
  });
});

describe("redactHeaders", () => {
  it("keeps the auth scheme and drops the credential", () => {
    const printed = redactHeaders({
      authorization: `Bearer ${ACCESS_TOKEN}`,
      "paypal-request-id": "studio-contract-abc-1-order-create",
    });
    expect(printed.authorization).toContain("Bearer");
    expect(printed.authorization).not.toContain(ACCESS_TOKEN);
    // A request id is the opposite of a secret: it is what a replay is keyed
    // on, and a reader needs to see it.
    expect(printed["paypal-request-id"]).toBe(
      "studio-contract-abc-1-order-create",
    );
  });

  it("masks a Basic credential too", () => {
    const basic = Buffer.from(`client-id:${CLIENT_SECRET}`).toString("base64");
    const printed = redactHeaders({ authorization: `Basic ${basic}` });
    expect(printed.authorization).not.toContain(basic);
  });
});
