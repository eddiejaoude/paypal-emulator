import { describe, expect, it } from "vitest";
import {
  maskHeaderValue,
  readAuthAssertion,
  redactForStorage,
  redactUrl,
  redactUserAgent,
  TRUNCATED_SUFFIX,
} from "@/lib/redact";

/**
 * redactForStorage is the one gate between a recorded exchange and the SQLite
 * file the Requests page reads — and, run again on the way out, between a
 * recorded exchange and a HAR / Postman export. A credential that gets past
 * it is stored on disk, rendered in the UI and written into a file the
 * developer sends to support, so these are the shapes it has to catch.
 */

const MASK = "••••••••";

describe("redactForStorage — OAuth token exchange", () => {
  it("masks the minted tokens and keeps the metadata", () => {
    const { responseBody } = redactForStorage({
      path: "/v1/oauth2/token",
      requestBody: "",
      responseBody: JSON.stringify({
        scope: "https://uri.paypal.com/services/payments/payment",
        access_token: "A21AAJ-real-bearer-token",
        refresh_token: "R21AAJ-refresh",
        id_token: "eyJhbGciOi.payload.sig",
        token_type: "Bearer",
        app_id: "APP-80W284485P519543T",
        expires_in: 32400,
        nonce: "2026-09-03T10:00:00Z",
      }),
    });

    expect(responseBody).not.toContain("A21AAJ-real-bearer-token");
    expect(responseBody).not.toContain("R21AAJ-refresh");
    expect(responseBody).not.toContain("eyJhbGciOi.payload.sig");

    const parsed = JSON.parse(responseBody) as Record<string, unknown>;
    expect(parsed.access_token).toBe(MASK);
    expect(parsed.refresh_token).toBe(MASK);
    expect(parsed.id_token).toBe(MASK);
    expect(parsed.token_type).toBe("Bearer");
    expect(parsed.expires_in).toBe(32400);
    expect(parsed.scope).toBe(
      "https://uri.paypal.com/services/payments/payment",
    );
    expect(parsed.app_id).toBe("APP-80W284485P519543T");
  });

  it("masks any field PayPal adds to the token response later", () => {
    const { responseBody } = redactForStorage({
      path: "/v1/oauth2/token",
      requestBody: "",
      responseBody: JSON.stringify({
        token_type: "Bearer",
        some_future_credential: "still-a-secret",
      }),
    });
    const parsed = JSON.parse(responseBody) as Record<string, unknown>;
    expect(parsed.some_future_credential).toBe(MASK);
    expect(parsed.token_type).toBe("Bearer");
  });

  it("boundary: masks token response fields named after keys every object inherits", () => {
    // The allow-list is an object literal, so a bare index found Object's own
    // members and let a field named `constructor` through unmasked (#778).
    // The lookup lowercases first, so `Constructor` reaches the same member.
    // `toString`, `hasOwnProperty` and `valueOf` were already masked before
    // the fix: lowercased, they are no longer Object.prototype members. They
    // stay as a guard in case the lowercasing ever changes.
    // `__proto__` arrives through JSON.parse so it is an own field, as it is
    // in a real body; the copy used to drop it through the setter (#777).
    const inherited = JSON.parse(
      '{"__proto__":"p","constructor":"c","Constructor":"C",' +
        '"toString":"t","hasOwnProperty":"h","valueOf":"v"}',
    ) as Record<string, string>;
    const { responseBody } = redactForStorage({
      path: "/v1/oauth2/token",
      requestBody: "",
      responseBody: JSON.stringify({ token_type: "Bearer", ...inherited }),
    });
    const parsed = JSON.parse(responseBody) as Record<string, unknown>;
    for (const key of Object.keys(inherited)) {
      expect(Object.hasOwn(parsed, key), key).toBe(true);
      expect(parsed[key], key).toBe(MASK);
    }
    expect(parsed.token_type).toBe("Bearer");
  });

  it("keeps the OAuth error fields readable", () => {
    const { responseBody } = redactForStorage({
      path: "/v1/oauth2/token?x=1",
      requestBody: "",
      responseBody: JSON.stringify({
        error: "invalid_client",
        error_description: "Client Authentication failed",
      }),
    });
    const parsed = JSON.parse(responseBody) as Record<string, unknown>;
    expect(parsed.error).toBe("invalid_client");
    expect(parsed.error_description).toBe("Client Authentication failed");
  });

  it("masks client_secret in a form-encoded request body", () => {
    const { requestBody } = redactForStorage({
      path: "/v1/oauth2/token",
      requestBody: "grant_type=client_credentials&client_secret=EL1tVxAjhT7c",
      responseBody: "",
    });
    expect(requestBody).toBe(
      `grant_type=client_credentials&client_secret=${MASK}`,
    );
  });

  it("masks password in a JSON request body", () => {
    const { requestBody } = redactForStorage({
      path: "/v1/oauth2/token",
      requestBody: JSON.stringify({
        grant_type: "password",
        username: "dev@example.com",
        password: "hunter2",
      }),
      responseBody: "",
    });
    const parsed = JSON.parse(requestBody) as Record<string, unknown>;
    expect(parsed.password).toBe(MASK);
    expect(parsed.username).toBe("dev@example.com");
    expect(parsed.grant_type).toBe("password");
  });
});

describe("redactForStorage — ending a token (#1024)", () => {
  // POST /v1/oauth2/token/terminate carries the bearer itself in a `token`
  // field. PayPal Emulator records its own "Mint a new token" call through this
  // gate, and a developer's app calling it through the recording proxy
  // comes through it too.
  it("masks the token being ended in a form body, and keeps the rest", () => {
    const { requestBody } = redactForStorage({
      path: "/v1/oauth2/token/terminate",
      requestBody:
        "token=A21AAJ-real-bearer-token&token_type_hint=ACCESS_TOKEN",
      responseBody: "",
    });
    expect(requestBody).toBe(`token=${MASK}&token_type_hint=ACCESS_TOKEN`);
  });

  it("masks it in a JSON body too", () => {
    const { requestBody } = redactForStorage({
      path: "/v1/oauth2/token/terminate",
      requestBody: JSON.stringify({ token: "A21AAJ-real-bearer-token" }),
      responseBody: "",
    });
    expect(requestBody).not.toContain("A21AAJ");
  });

  it("keeps only the OAuth error fields of PayPal's answer", () => {
    const { responseBody } = redactForStorage({
      path: "/v1/oauth2/token/terminate",
      requestBody: "",
      responseBody: JSON.stringify({
        error: "invalid_request",
        error_description: "Bad token",
        access_token: "A21AAJ-echoed",
      }),
    });
    expect(JSON.parse(responseBody)).toEqual({
      error: "invalid_request",
      error_description: "Bad token",
      access_token: MASK,
    });
  });

  it("leaves a `token` field off that path alone", () => {
    const { requestBody } = redactForStorage({
      path: "/v2/checkout/orders",
      requestBody: "token=paypal-emulator-mock",
      responseBody: "",
    });
    expect(requestBody).toBe("token=paypal-emulator-mock");
  });
});

describe("redactForStorage — every other path", () => {
  it("masks a raw card number and CVV, at any depth", () => {
    const { requestBody } = redactForStorage({
      path: "/v2/checkout/orders",
      requestBody: JSON.stringify({
        intent: "CAPTURE",
        payment_source: {
          card: {
            number: "4111111111111111",
            security_code: "123",
            expiry: "2030-01",
            name: "Dev Tester",
          },
        },
      }),
      responseBody: "",
    });
    expect(requestBody).not.toContain("4111111111111111");
    expect(requestBody).not.toContain('"123"');
    const parsed = JSON.parse(requestBody) as {
      payment_source: { card: Record<string, unknown> };
    };
    expect(parsed.payment_source.card.number).toBe(MASK);
    expect(parsed.payment_source.card.security_code).toBe(MASK);
    expect(parsed.payment_source.card.expiry).toBe("2030-01");
    expect(parsed.payment_source.card.name).toBe("Dev Tester");
  });

  it("leaves a `number` that is not a card number alone", () => {
    const { requestBody } = redactForStorage({
      path: "/v2/invoicing/invoices",
      requestBody: JSON.stringify({ detail: { number: "INV-0007" } }),
      responseBody: "",
    });
    const parsed = JSON.parse(requestBody) as {
      detail: Record<string, unknown>;
    };
    expect(parsed.detail.number).toBe("INV-0007");
  });

  it("masks the bank coordinates of an ACH debit, at any depth", () => {
    const { requestBody } = redactForStorage({
      path: "/v2/checkout/orders",
      requestBody: JSON.stringify({
        intent: "CAPTURE",
        payment_source: {
          bank: {
            ach_debit: {
              account_number: "123456789",
              routing_number: "021000021",
              account_type: "CHECKING",
              name: "Dev Tester",
            },
          },
        },
      }),
      responseBody: "",
    });
    expect(requestBody).not.toContain("123456789");
    expect(requestBody).not.toContain("021000021");
    const parsed = JSON.parse(requestBody) as {
      payment_source: { bank: { ach_debit: Record<string, unknown> } };
    };
    const ach = parsed.payment_source.bank.ach_debit;
    expect(ach.account_number).toBe(MASK);
    expect(ach.routing_number).toBe(MASK);
    // What makes the recording useful is untouched.
    expect(ach.account_type).toBe("CHECKING");
    expect(ach.name).toBe("Dev Tester");
  });

  it("masks a SEPA iban and leaves the bank's public identifier readable", () => {
    const { requestBody } = redactForStorage({
      path: "/v2/checkout/orders",
      requestBody: JSON.stringify({
        payment_source: {
          bank: {
            sepa_debit: { iban: "DE89370400440532013000", bic: "COBADEFFXXX" },
          },
        },
      }),
      responseBody: "",
    });
    expect(requestBody).not.toContain("DE89370400440532013000");
    const parsed = JSON.parse(requestBody) as {
      payment_source: { bank: { sepa_debit: Record<string, unknown> } };
    };
    expect(parsed.payment_source.bank.sepa_debit.iban).toBe(MASK);
    // A BIC names the institution the payer chose, not the account, and it is
    // published — masking it would cost the log a fact and buy nothing.
    expect(parsed.payment_source.bank.sepa_debit.bic).toBe("COBADEFFXXX");
  });

  it("masks bank coordinates in a body too broken to parse", () => {
    const { requestBody } = redactForStorage({
      path: "/v2/checkout/orders",
      requestBody:
        '{"payment_source":{"bank":{"account_number":"123456789","routing_number":"021000021","iban":"DE89370400440532013000","acco',
      responseBody: "",
    });
    expect(requestBody).not.toContain("123456789");
    expect(requestBody).not.toContain("021000021");
    expect(requestBody).not.toContain("DE89370400440532013000");
    expect(requestBody).toContain(MASK);
  });

  it("masks a bank account number in a form-encoded body", () => {
    const { requestBody } = redactForStorage({
      path: "/v1/payments/payouts",
      requestBody: "currency=EUR&account_number=123456789&iban=DE8937040044",
      responseBody: "",
    });
    expect(requestBody).toBe(
      `currency=EUR&account_number=${MASK}&iban=${MASK}`,
    );
  });

  it("masks an Authorization value carried inside a body", () => {
    const { requestBody, responseBody } = redactForStorage({
      path: "/v1/notifications/webhooks",
      requestBody: JSON.stringify({
        headers: { Authorization: "Bearer A21AAJ-inner-token" },
      }),
      responseBody: "Authorization: Basic Y2xpZW50OnNlY3JldA==",
    });
    expect(requestBody).not.toContain("A21AAJ-inner-token");
    expect(responseBody).not.toContain("Y2xpZW50OnNlY3JldA==");
    expect(responseBody).toContain(MASK);
  });

  it("masks a token even off the token path", () => {
    const { responseBody } = redactForStorage({
      path: "/v1/identity/generate-token",
      requestBody: "",
      responseBody: JSON.stringify({
        client_token: "visible",
        access_token: "A21AAJ-elsewhere",
      }),
    });
    const parsed = JSON.parse(responseBody) as Record<string, unknown>;
    expect(parsed.access_token).toBe(MASK);
    expect(parsed.client_token).toBe("visible");
  });

  it("still masks a body too broken to parse", () => {
    const { responseBody } = redactForStorage({
      path: "/v1/oauth2/token",
      requestBody: "",
      responseBody: '{"access_token":"A21AAJ-truncated","expires_i',
    });
    expect(responseBody).not.toContain("A21AAJ-truncated");
    expect(responseBody).toContain(MASK);
  });

  it("leaves the proxy's binary placeholder untouched", () => {
    const placeholder = "<binary image/png, 12345 bytes>";
    const { requestBody, responseBody } = redactForStorage({
      path: "/v1/invoicing/invoices/INV-1/qr-code",
      requestBody: placeholder,
      responseBody: placeholder,
    });
    expect(requestBody).toBe(placeholder);
    expect(responseBody).toBe(placeholder);
  });

  it("is idempotent — masking an already-masked body changes nothing", () => {
    const once = redactForStorage({
      path: "/v1/oauth2/token",
      requestBody: "client_secret=shh",
      responseBody: JSON.stringify({ access_token: "A21", token_type: "B" }),
    });
    const twice = redactForStorage({ path: "/v1/oauth2/token", ...once });
    expect(twice).toEqual(once);
  });

  it("leaves an ordinary exchange completely alone", () => {
    const body = JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: "26.00" } }],
    });
    expect(
      redactForStorage({
        path: "/v2/checkout/orders",
        requestBody: body,
        responseBody: "",
      }).requestBody,
    ).toBe(body);
  });

  it("boundary: leaves fields named after keys every object inherits alone", () => {
    // SECRET_KEYS is an object literal, so a bare index found Object's own
    // members and masked a field named `constructor` or `__proto__` (#719).
    const json =
      '{"__proto__":"p","constructor":"c","toString":"t","hasOwnProperty":"h"}';
    const form = "__proto__=p&constructor=c&toString=t&hasOwnProperty=h";
    for (const requestBody of [json, form]) {
      expect(
        redactForStorage({
          path: "/v2/checkout/orders",
          requestBody,
          responseBody: "",
        }).requestBody,
      ).toBe(requestBody);
    }
  });

  it("boundary: keeps a __proto__ field as data instead of dropping it", () => {
    // The copy assigned `out[key] = …`, which hit Object.prototype's setter:
    // a string was ignored and the field vanished from the log (#777).
    expect(
      redactForStorage({
        path: "/v2/checkout/orders",
        requestBody: '{"__proto__":"x","id":"1"}',
        responseBody: "",
      }).requestBody,
    ).toBe('{"__proto__":"x","id":"1"}');
  });

  it("boundary: masks a credential inside an object-valued __proto__", () => {
    // An object value used to become the copy's prototype, so the field and
    // everything under it vanished; now it is walked and masked like any
    // other member, and nothing reaches Object.prototype.
    const { requestBody } = redactForStorage({
      path: "/v2/checkout/orders",
      requestBody: '{"__proto__":{"access_token":"tok","polluted":"yes"}}',
      responseBody: "",
    });
    expect(requestBody).toBe(
      `{"__proto__":{"access_token":"${MASK}","polluted":"yes"}}`,
    );
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
  });
});

/**
 * Log in with PayPal (#983): the authorization code and the PKCE verifier are
 * credentials wherever they travel, and the user-info answer is a person.
 */
describe("redactForStorage — Log in with PayPal", () => {
  const CODE = "C21AA-OFFLINE-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
  const VERIFIER = "v".repeat(43);

  it("masks code and code_verifier in a form-encoded code exchange, and keeps the rest byte for byte", () => {
    const requestBody =
      `grant_type=authorization_code&code=${CODE}` +
      "&redirect_uri=http%3A%2F%2F127.0.0.1%3A2997%2Fcb" +
      `&code_verifier=${VERIFIER}`;
    const masked = redactForStorage({
      path: "/v1/oauth2/token",
      requestBody,
      responseBody: "",
    }).requestBody;
    expect(masked).not.toContain(CODE);
    expect(masked).not.toContain(VERIFIER);
    expect(masked).toBe(
      `grant_type=authorization_code&code=${MASK}` +
        "&redirect_uri=http%3A%2F%2F127.0.0.1%3A2997%2Fcb" +
        `&code_verifier=${MASK}`,
    );
  });

  it("masks code and code_verifier in a JSON body sent to the token endpoint", () => {
    const masked = JSON.parse(
      redactForStorage({
        path: "/v1/oauth2/token",
        requestBody: JSON.stringify({
          grant_type: "authorization_code",
          code: CODE,
          code_verifier: VERIFIER,
        }),
        responseBody: "",
      }).requestBody,
    ) as Record<string, unknown>;
    expect(masked).toEqual({
      grant_type: "authorization_code",
      code: MASK,
      code_verifier: MASK,
    });
  });

  it("boundary: a `code` field off the token path is ordinary data, a code_verifier never is", () => {
    const body = JSON.stringify({
      code: "INSTRUMENT_DECLINED",
      code_verifier: VERIFIER,
    });
    const masked = JSON.parse(
      redactForStorage({
        path: "/v2/checkout/orders",
        requestBody: body,
        responseBody: "",
      }).requestBody,
    ) as Record<string, unknown>;
    expect(masked.code).toBe("INSTRUMENT_DECLINED");
    expect(masked.code_verifier).toBe(MASK);
  });

  it("masks a truncated body's code_verifier by pattern", () => {
    const masked = redactForStorage({
      path: "/v2/checkout/orders",
      requestBody: `{"code_verifier": "${VERIFIER}", "cut`,
      responseBody: "",
    }).requestBody;
    expect(masked).not.toContain(VERIFIER);
  });

  it("masks the code exchange's refresh_token and access_token by the token allow-list", () => {
    const parsed = JSON.parse(
      redactForStorage({
        path: "/v1/oauth2/token",
        requestBody: "",
        responseBody: JSON.stringify({
          scope: "openid email",
          access_token: "A21AA-LOGIN-OFFLINE-secret",
          token_type: "Bearer",
          expires_in: 28800,
          refresh_token: "R23AA-LOGIN-OFFLINE-secret",
          nonce: "2026-10-29T00:00:00.000Z",
        }),
      }).responseBody,
    ) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      scope: "openid email",
      access_token: MASK,
      refresh_token: MASK,
      token_type: "Bearer",
      expires_in: 28800,
    });
  });

  it.each([
    "/v1/identity/openidconnect/userinfo",
    "/v1/identity/oauth2/userinfo?schema=openid",
  ])("keeps the identifiers and flags of %s and masks the person", (path) => {
    const parsed = JSON.parse(
      redactForStorage({
        path,
        requestBody: "",
        responseBody: JSON.stringify({
          user_id: "emulator-user-avery",
          sub: "emulator-user-avery",
          name: "Avery Moss",
          given_name: "Avery",
          family_name: "Moss",
          email: "avery.moss@example.com",
          email_verified: true,
          address: { street_address: "1 Example Way", country: "US" },
          verified_account: true,
          account_type: "PERSONAL",
          some_future_field: "a person's detail",
        }),
      }).responseBody,
    ) as Record<string, unknown>;
    expect(parsed).toEqual({
      user_id: "emulator-user-avery",
      sub: "emulator-user-avery",
      name: MASK,
      given_name: MASK,
      family_name: MASK,
      email: MASK,
      email_verified: true,
      address: MASK,
      verified_account: true,
      account_type: "PERSONAL",
      some_future_field: MASK,
    });
  });

  it("boundary: keeps an error envelope's name beside its message, and masks a user-info body no parser claims", () => {
    const envelope = JSON.parse(
      redactForStorage({
        path: "/v1/identity/openidconnect/userinfo",
        requestBody: "",
        responseBody: JSON.stringify({
          name: "AUTHENTICATION_FAILURE",
          message: "Authentication failed.",
        }),
      }).responseBody,
    ) as Record<string, unknown>;
    expect(envelope.name).toBe("AUTHENTICATION_FAILURE");

    const truncated = redactForStorage({
      path: "/v1/identity/openidconnect/userinfo",
      requestBody: "",
      responseBody: '{"user_id":"x","email":"avery.moss@example.com","na',
    }).responseBody;
    expect(truncated).toBe(MASK);
  });
});

describe("redactUrl", () => {
  it("masks code and code_verifier in a callback URL and keeps state and everything else", () => {
    expect(
      redactUrl(
        "http://127.0.0.1:2997/api/auth/callback/paypal?code=C21AA-OFFLINE-xyz&scope=openid%20email&state=abc#frag",
      ),
    ).toBe(
      `http://127.0.0.1:2997/api/auth/callback/paypal?code=${MASK}&scope=openid%20email&state=abc#frag`,
    );
    expect(redactUrl(`/v1/oauth2/token?code_verifier=${"v".repeat(43)}`)).toBe(
      `/v1/oauth2/token?code_verifier=${MASK}`,
    );
  });

  it("boundary: no query, an empty query and an already masked URL come back unchanged", () => {
    expect(redactUrl("/v2/checkout/orders/ORD-1")).toBe(
      "/v2/checkout/orders/ORD-1",
    );
    expect(redactUrl("/v2/checkout/orders?")).toBe("/v2/checkout/orders?");
    const masked = `/cb?code=${MASK}&state=s`;
    expect(redactUrl(masked)).toBe(masked);
  });

  it("masks a token in a query, as the body rules would", () => {
    expect(redactUrl("/x?access_token=A21AA-secret&page=2")).toBe(
      `/x?access_token=${MASK}&page=2`,
    );
  });
});

/**
 * What a webhook handler answers is stored too (#1220), through the same
 * rule, and it is less tidy than PayPal's answers: an error object that
 * echoes a header, an HTML error page, a body cut off at the cap.
 */
describe("redactForStorage — a handler's answer (#1220)", () => {
  const stored = (responseBody: string) =>
    redactForStorage({ path: "", requestBody: "", responseBody }).responseBody;

  it("masks a credential inside a JSON string value", () => {
    const body = stored(
      JSON.stringify({ error: "Authorization: Bearer abc.def rejected" }),
    );
    expect(body).not.toContain("abc.def");
    expect(JSON.parse(body)).toEqual({
      error: `Authorization: Bearer ${MASK} rejected`,
    });
  });

  it("masks a credential an HTML error page printed", () => {
    const body = stored(
      '<html><pre>Authorization: Basic dXNlcjpwYXNz\n"refresh_token":"r-1"</pre></html>',
    );
    expect(body).not.toContain("dXNlcjpwYXNz");
    expect(body).not.toContain("r-1");
    expect(body.startsWith("<html>")).toBe(true);
  });

  it("stops the mask at markup, so the page keeps its structure", () => {
    expect(
      stored("<html><pre>Authorization: Bearer abc</pre><p>x=1&y=2</p></html>"),
    ).toBe(
      `<html><pre>Authorization: Bearer ${MASK}</pre><p>x=1&y=2</p></html>`,
    );
    expect(stored("<r><a>Authorization: Basic zzz</a></r>")).toBe(
      `<r><a>Authorization: Basic ${MASK}</a></r>`,
    );
    expect(stored("Bearer seen: Authorization: Bearer xyz<br>next")).toBe(
      `Bearer seen: Authorization: Bearer ${MASK}<br>next`,
    );
  });

  it("masks a secret whose value the end of the text cut off", () => {
    const body = stored('{"ok":false,"access_token":"paypal-emulator-mock');
    expect(body).not.toContain("paypal-emulator-mock");
    expect(body).toBe(`{"ok":false,"access_token":"${MASK}`);
    // Idempotent like every other rule here.
    expect(stored(body)).toBe(body);
  });

  it("boundary: masks a code_verifier whose value the end of the text cut off", () => {
    const body = stored('{"code_verifier":"pkce-verifier-tail');
    expect(body).toBe(`{"code_verifier":"${MASK}`);
  });
});

describe("maskHeaderValue", () => {
  it("keeps an authorization scheme and masks its credential", () => {
    expect(maskHeaderValue("Authorization", "Bearer abc")).toBe(
      `Bearer ${MASK}`,
    );
  });

  it("masks the userinfo and credential parameters of a location", () => {
    expect(
      maskHeaderValue(
        "location",
        "https://u:pw@app.test/cb?state=s&access_token=t#id_token=i",
      ),
    ).toBe(
      `https://${MASK}@app.test/cb?state=s&access_token=${MASK}#id_token=${MASK}`,
    );
    // An ordinary redirect keeps every byte.
    expect(maskHeaderValue("Location", "/thanks?order=ORD-1")).toBe(
      "/thanks?order=ORD-1",
    );
  });

  it("leaves every other header alone", () => {
    expect(maskHeaderValue("retry-after", "30")).toBe("30");
  });
});

/** One JWT part, base64url without padding, the way a JWT library writes it. */
function jwtPart(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

describe("readAuthAssertion (#1243)", () => {
  // PayPal's own documented example: standard base64, `=` padded, unsigned.
  // https://developer.paypal.com/api/rest/requests/#paypal-auth-assertion
  const PAYPAL_EXAMPLE =
    "ew0KICAiYWxnIjogIm5vbmUiDQp9.ew0KICAiaXNzIjogImNsaWVudF9pZCIsDQogICJwYXllcl9pZCI6ICJtZXJjaGFudF9wYXllcl9pZCINCn0=.";
  const EXAMPLE_CLAIMS = {
    alg: "none",
    signed: false,
    iss: "client_id",
    payer_id: "merchant_payer_id",
  };

  it("reads PayPal's documented example", () => {
    expect(readAuthAssertion(PAYPAL_EXAMPLE)).toEqual(EXAMPLE_CLAIMS);
  });

  it("reads an unpadded base64url assertion the same as the padded one", () => {
    const unpadded = `${jwtPart({ alg: "none" })}.${jwtPart({
      iss: "client_id",
      payer_id: "merchant_payer_id",
    })}.`;
    expect(unpadded).not.toContain("=");
    expect(readAuthAssertion(unpadded)).toEqual(EXAMPLE_CLAIMS);
  });

  it("keeps an email when the assertion names no payer_id", () => {
    expect(
      readAuthAssertion(
        `${jwtPart({ alg: "none" })}.${jwtPart({ iss: "c", email: "m@example.com" })}.`,
      ),
    ).toEqual({ alg: "none", signed: false, iss: "c", email: "m@example.com" });
  });

  it("drops every other claim, and a payer_id that is not a string", () => {
    const claims = readAuthAssertion(
      `${jwtPart({ alg: "none", kid: "k1" })}.${jwtPart({
        iss: "client_id",
        payer_id: 12345,
        exp: 1_900_000_000,
        aud: "https://api-m.sandbox.paypal.com",
        nested: { payer_id: "hidden" },
      })}.`,
    );
    expect(claims).toEqual({ alg: "none", signed: false, iss: "client_id" });
  });

  it("marks a signed assertion and keeps its alg, never the signature", () => {
    const token = `${jwtPart({ alg: "HS256" })}.${jwtPart({ payer_id: "P1" })}.SIGNATURE-BYTES`;
    const claims = readAuthAssertion(token);
    expect(claims).toEqual({ alg: "HS256", signed: true, payer_id: "P1" });
    expect(JSON.stringify(claims)).not.toContain("SIGNATURE-BYTES");
  });

  it("cuts a long claim at 256 characters", () => {
    const claims = readAuthAssertion(
      `${jwtPart({ alg: "none" })}.${jwtPart({ iss: "i".repeat(1_000) })}.`,
    );
    expect(claims).toMatchObject({
      iss: `${"i".repeat(256)}${TRUNCATED_SUFFIX}`,
    });
  });

  it.each([
    ["a single word", "abc"],
    ["an empty string", ""],
    [
      "a payload that is a JSON array",
      `${jwtPart({ alg: "none" })}.${jwtPart([1, 2])}.`,
    ],
    ["two parts of invalid base64", "!!!.@@@"],
    [
      "a header that is not JSON",
      `${Buffer.from("nope").toString("base64url")}.${jwtPart({})}.`,
    ],
    ["four parts", `${jwtPart({})}.${jwtPart({})}.sig.extra`],
  ])("answers unreadable for %s", (_label, value) => {
    expect(readAuthAssertion(value)).toEqual({ unreadable: true });
  });

  it("never returns the token it read", () => {
    expect(JSON.stringify(readAuthAssertion(PAYPAL_EXAMPLE))).not.toContain(
      PAYPAL_EXAMPLE,
    );
  });
});

describe("redactUserAgent (#1243)", () => {
  it("keeps an ordinary client name as it was sent", () => {
    expect(redactUserAgent("PayPal-Node-SDK/1.0")).toBe("PayPal-Node-SDK/1.0");
  });

  it("cuts a 2,000-character agent at 256 characters with the truncation suffix", () => {
    expect(redactUserAgent("a".repeat(2_000))).toBe(
      `${"a".repeat(256)}${TRUNCATED_SUFFIX}`,
    );
  });

  it("masks a credential an agent carries", () => {
    expect(redactUserAgent("client authorization=Bearer xyz")).toBe(
      `client authorization=Bearer ${MASK}`,
    );
  });
});
