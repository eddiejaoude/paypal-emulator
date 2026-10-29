import type { GenericOAuthUserInfo } from "better-auth/plugins/generic-oauth";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_EMULATOR_URL,
  EMULATOR_DEMO_CLIENT,
  PAYPAL_PROVIDER_ID,
  PayPalLoginConfigError,
  SANDBOX_ENDPOINTS,
  emulatorEndpoints,
  mapPayPalProfile,
  paypalLogin,
  paypalSubject,
} from "../../src/lib/paypal-login";

/**
 * A user-info body as Better Auth hands it over. The fields are whatever
 * PayPal's JSON held, wrong types included, which is what the boundary cases
 * below feed in; `emailVerified` is Better Auth's own.
 */
function profile(fields: Record<string, unknown>): GenericOAuthUserInfo {
  const info: GenericOAuthUserInfo = { emailVerified: false };
  Object.assign(info, fields);
  return info;
}

const SANDBOX_CREDENTIALS = {
  PAYPAL_CLIENT_ID: "sandbox-client",
  PAYPAL_CLIENT_SECRET: "sandbox-secret",
};

describe("target selection", () => {
  it.each([
    ["unset", {}],
    ["empty", { PAYPAL_LOGIN_TARGET: "" }],
    ["whitespace only", { PAYPAL_LOGIN_TARGET: "   " }],
    ["emulator", { PAYPAL_LOGIN_TARGET: "emulator" }],
    ["emulator with padding", { PAYPAL_LOGIN_TARGET: " emulator " }],
  ])("defaults to the emulator when the target is %s", (_label, env) => {
    expect(paypalLogin(env).target).toBe("emulator");
  });

  it("selects the sandbox when asked, with credentials", () => {
    expect(
      paypalLogin({ PAYPAL_LOGIN_TARGET: "sandbox", ...SANDBOX_CREDENTIALS })
        .target,
    ).toBe("sandbox");
  });

  it.each(["live", "production", "Sandbox", "EMULATOR", "sandbox,emulator"])(
    "refuses an unknown target %j and names the two it accepts",
    (value) => {
      expect(() => paypalLogin({ PAYPAL_LOGIN_TARGET: value })).toThrow(
        PayPalLoginConfigError,
      );
      expect(() => paypalLogin({ PAYPAL_LOGIN_TARGET: value })).toThrow(
        `PAYPAL_LOGIN_TARGET must be emulator or sandbox, not ${JSON.stringify(value)}.`,
      );
    },
  );
});

describe("endpoint building", () => {
  it("puts the consent page at /connect and the API calls behind the recording proxy", () => {
    expect(emulatorEndpoints("http://127.0.0.1:4000")).toEqual({
      authorizationUrl: "http://127.0.0.1:4000/connect",
      tokenUrl: "http://127.0.0.1:4000/api/paypal/v1/oauth2/token",
      userInfoUrl:
        "http://127.0.0.1:4000/api/paypal/v1/identity/openidconnect/userinfo",
    });
  });

  it("uses the default emulator origin when PAYPAL_EMULATOR_URL is unset or blank", () => {
    const expected = emulatorEndpoints(DEFAULT_EMULATOR_URL);
    expect(paypalLogin({}).endpoints).toEqual(expected);
    expect(paypalLogin({ PAYPAL_EMULATOR_URL: "  " }).endpoints).toEqual(
      expected,
    );
  });

  it.each([
    ["http://127.0.0.1:2999/", "http://127.0.0.1:2999"],
    ["http://localhost:4100", "http://localhost:4100"],
    ["http://[::1]:2999", "http://[::1]:2999"],
    // Only the origin is kept, so a pasted dashboard link still works.
    ["http://127.0.0.1:2999/dashboard/requests?x=1", "http://127.0.0.1:2999"],
    [" http://127.0.0.1:2999 ", "http://127.0.0.1:2999"],
  ])("accepts the loopback address %j as %j", (raw, origin) => {
    expect(paypalLogin({ PAYPAL_EMULATOR_URL: raw }).endpoints).toEqual(
      emulatorEndpoints(origin),
    );
  });

  it.each([
    "https://127.0.0.1:2999",
    "http://paypal-emulator.example:2999",
    "http://10.0.0.5:2999",
    "https://www.sandbox.paypal.com",
  ])("refuses the non-loopback or non-http address %j", (raw) => {
    expect(() => paypalLogin({ PAYPAL_EMULATOR_URL: raw })).toThrow(
      "PAYPAL_EMULATOR_URL must be a loopback http address such as " +
        `${DEFAULT_EMULATOR_URL}. Use PAYPAL_LOGIN_TARGET=sandbox for PayPal's sandbox.`,
    );
  });

  it.each(["127.0.0.1:2999", "not a url"])(
    "refuses %j, which is not a URL, quoting it",
    (raw) => {
      expect(() => paypalLogin({ PAYPAL_EMULATOR_URL: raw })).toThrow(
        `PAYPAL_EMULATOR_URL is not a URL: ${JSON.stringify(raw)}.`,
      );
    },
  );

  it("uses PayPal's sandbox endpoints on the sandbox target and ignores PAYPAL_EMULATOR_URL", () => {
    const login = paypalLogin({
      PAYPAL_LOGIN_TARGET: "sandbox",
      PAYPAL_EMULATOR_URL: "not a url",
      ...SANDBOX_CREDENTIALS,
    });
    expect(login.endpoints).toEqual(SANDBOX_ENDPOINTS);
    expect(login.config.authorizationUrl).toBe(
      "https://www.sandbox.paypal.com/connect",
    );
    expect(login.config.tokenUrl).toBe(SANDBOX_ENDPOINTS.tokenUrl);
    expect(login.config.userInfoUrl).toBe(SANDBOX_ENDPOINTS.userInfoUrl);
  });
});

describe("provider configuration", () => {
  it("signs in to the emulator as the documented demo client by default", () => {
    const { config } = paypalLogin({});
    expect(config.providerId).toBe(PAYPAL_PROVIDER_ID);
    expect(config.clientId).toBe(EMULATOR_DEMO_CLIENT.clientId);
    expect(config.clientSecret).toBe(EMULATOR_DEMO_CLIENT.clientSecret);
  });

  it("uses the client a developer registered instead of the demo one", () => {
    const { config } = paypalLogin({
      PAYPAL_CLIENT_ID: " my-client ",
      PAYPAL_CLIENT_SECRET: " my-secret ",
    });
    expect(config.clientId).toBe("my-client");
    expect(config.clientSecret).toBe("my-secret");
  });

  it("sends the sandbox credentials, trimmed, on the sandbox target", () => {
    const { config } = paypalLogin({
      PAYPAL_LOGIN_TARGET: "sandbox",
      PAYPAL_CLIENT_ID: "  sandbox-client\n",
      PAYPAL_CLIENT_SECRET: "\tsandbox-secret ",
    });
    expect(config.clientId).toBe("sandbox-client");
    expect(config.clientSecret).toBe("sandbox-secret");
  });

  it("authenticates to the token service with HTTP Basic, asks for the three scopes and sends PKCE", () => {
    for (const env of [
      {},
      { PAYPAL_LOGIN_TARGET: "sandbox", ...SANDBOX_CREDENTIALS },
    ]) {
      const { config } = paypalLogin(env);
      expect(config.tokenEndpointAuth).toEqual({
        method: "client_secret_basic",
      });
      expect(config.scopes).toEqual(["openid", "profile", "email"]);
      expect(config.pkce).toBe(true);
    }
  });

  it.each([
    ["neither credential", {}],
    ["no secret", { PAYPAL_CLIENT_ID: "sandbox-client" }],
    ["no client id", { PAYPAL_CLIENT_SECRET: "sandbox-secret" }],
    [
      "whitespace credentials",
      { PAYPAL_CLIENT_ID: "  ", PAYPAL_CLIENT_SECRET: "\t" },
    ],
  ])(
    "refuses the sandbox target with %s rather than fall back to the demo client",
    (_label, credentials) => {
      expect(() =>
        paypalLogin({ PAYPAL_LOGIN_TARGET: "sandbox", ...credentials }),
      ).toThrow(
        "PAYPAL_LOGIN_TARGET=sandbox needs PAYPAL_CLIENT_ID and " +
          "PAYPAL_CLIENT_SECRET from your sandbox app at " +
          "https://developer.paypal.com/dashboard/applications/sandbox.",
      );
    },
  );

  it("keys the account on user_id through accountSubject", async () => {
    const { config } = paypalLogin({});
    const subject = await config.accountSubject?.({
      tokens: {},
      profile: profile({ user_id: "emulator-user-avery", sub: "other" }),
    });
    expect(subject).toBe("emulator-user-avery");
  });
});

describe("paypalSubject", () => {
  it("returns user_id", () => {
    expect(
      paypalSubject(
        profile({ user_id: "emulator-user-avery", sub: "emulator-user-avery" }),
      ),
    ).toBe("emulator-user-avery");
  });

  it("keeps user_id when sub disagrees, so an account's identity never switches fields", () => {
    expect(
      paypalSubject(profile({ user_id: "from-user-id", sub: "from-sub" })),
    ).toBe("from-user-id");
  });

  it.each([
    ["absent, with sub present", { sub: "emulator-user-avery" }],
    ["empty", { user_id: "" }],
    ["null", { user_id: null }],
    ["a number", { user_id: 42 }],
  ])(
    "refuses a profile whose user_id is %s, naming #1172",
    (_label, fields) => {
      expect(() => paypalSubject(profile(fields))).toThrow(
        PayPalLoginConfigError,
      );
      expect(() => paypalSubject(profile(fields))).toThrow(/user_id.*#1172/);
    },
  );
});

describe("mapPayPalProfile", () => {
  it("stores the name, email and verification PayPal shared", () => {
    expect(
      mapPayPalProfile(
        profile({
          name: "Avery Moss",
          given_name: "Avery",
          family_name: "Moss",
          email: "avery.moss@example.com",
          email_verified: true,
        }),
      ),
    ).toEqual({
      name: "Avery Moss",
      email: "avery.moss@example.com",
      emailVerified: true,
    });
  });

  it.each([
    [
      "given and family name",
      { given_name: "Casey", family_name: "Lin" },
      "Casey Lin",
    ],
    ["given name only", { given_name: "Casey" }, "Casey"],
    ["family name only", { family_name: "Lin" }, "Lin"],
    [
      "a blank name beside the parts",
      { name: "   ", given_name: "Casey", family_name: "Lin" },
      "Casey Lin",
    ],
  ])("builds the name from %s", (_label, fields, name) => {
    expect(mapPayPalProfile(profile(fields)).name).toBe(name);
  });

  it.each([
    ["no name fields", {}],
    ["blank name fields", { name: "", given_name: " ", family_name: "" }],
    ["non-string name fields", { name: 7, given_name: null }],
  ])("falls back to a neutral name with %s", (_label, fields) => {
    expect(mapPayPalProfile(profile(fields)).name).toBe("PayPal user");
  });

  it("stores no email when PayPal shared none, and an unverified email as unverified", () => {
    expect(mapPayPalProfile(profile({})).email).toBeNull();
    expect(mapPayPalProfile(profile({ email: 12 })).email).toBeNull();
    expect(
      mapPayPalProfile(
        profile({ email: "casey.lin@example.net", email_verified: false }),
      ),
    ).toMatchObject({ email: "casey.lin@example.net", emailVerified: false });
  });

  it.each([["true"], [1], [null], [undefined]])(
    "treats email_verified %j as unverified: only the boolean true counts",
    (value) => {
      expect(
        mapPayPalProfile(profile({ email_verified: value })).emailVerified,
      ).toBe(false);
    },
  );
});
