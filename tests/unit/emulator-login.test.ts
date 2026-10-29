/**
 * The mock Log in with PayPal provider (#983), framework-independent: every
 * test drives the same HTTP contract an auth library would, through the real
 * emulator route (app/api/mock/[...path]/route.ts) and the consent page's own
 * Server Actions (app/actions/login.ts). Nothing here is client-library
 * specific; the Better Auth example's suite is in examples/nextjs-login.
 *
 * Two synthetic clients and three synthetic identities, no network, and a
 * throwaway data directory.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import type * as RouteModule from "@/app/api/mock/[...path]/route";
import type * as LoginActions from "@/app/actions/login";
import type * as LoginModule from "@/lib/emulator/login";

const CLIENT_A = {
  client_id: "login-app-a",
  client_secret: "login-secret-a",
  redirect_uris: [
    "http://127.0.0.1:4100/callback",
    "http://127.0.0.1:4100/return?keep=1",
  ],
};
const CLIENT_B = {
  client_id: "login-app-b",
  client_secret: "login-secret-b",
  redirect_uris: ["http://127.0.0.1:4200/callback"],
};
const REGISTRY = JSON.stringify([CLIENT_A, CLIENT_B]);
const ENV = "PAYPAL_EMULATOR_LOGIN_CLIENTS";

const previousRegistry = process.env[ENV];
process.env[ENV] = REGISTRY;

tempDataDir("emulator-login", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

/** The headers the mocked `headers()` answers the actions with. */
let requestHeaders: Record<string, string> = { host: "localhost:2999" };
vi.mock("next/headers", () => ({
  headers: async () => new Headers(requestHeaders),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

let route: typeof RouteModule;
let actions: typeof LoginActions;
let login: typeof LoginModule;

// Imported here, not at the top, so the route and the actions arrive after
// tempDataDir and the client registry are in place, the convention the other
// emulator route tests follow (see tests/support/temp-data-dir.ts).
beforeAll(async () => {
  route = await import("@/app/api/mock/[...path]/route");
  actions = await import("@/app/actions/login");
  login = await import("@/lib/emulator/login");
});

afterEach(() => {
  requestHeaders = { host: "localhost:2999" };
  process.env[ENV] = REGISTRY;
  vi.restoreAllMocks();
});

afterAll(() => {
  if (previousRegistry === undefined) delete process.env[ENV];
  else process.env[ENV] = previousRegistry;
});

// ─── Helpers ────────────────────────────────────────────────────────────────

const AVERY = "emulator-user-avery";
const BLAKE = "emulator-user-blake";

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
}

/** A valid authorization request for client A, overridable per field. */
function authParams(
  overrides: Record<string, string | undefined> = {},
): Record<string, string> {
  const base: Record<string, string | undefined> = {
    flowEntry: "static",
    client_id: CLIENT_A.client_id,
    response_type: "code",
    scope: "openid profile email",
    redirect_uri: CLIENT_A.redirect_uris[0],
    state: "state-123",
    ...overrides,
  };
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Approve on the consent page as `userId`; the URL the browser lands on. */
async function approve(
  params: Record<string, string>,
  userId = AVERY,
): Promise<URL> {
  const result = await actions.approveLoginAction(params, userId);
  expect(result).toMatchObject({ success: true });
  if (!result.redirectUrl) throw new Error("approve gave no redirect URL");
  return new URL(result.redirectUrl);
}

async function codeFor(
  params: Record<string, string>,
  userId = AVERY,
): Promise<string> {
  const landed = await approve(params, userId);
  const code = landed.searchParams.get("code");
  if (!code) throw new Error("approve returned no code");
  return code;
}

function basic(client: { client_id: string; client_secret: string }): string {
  return `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`;
}

async function exchange(
  form: Record<string, string>,
  authorization: string | null = basic(CLIENT_A),
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
  };
  if (authorization) headers.authorization = authorization;
  const res = await route.POST(
    loopbackRequest("/api/mock/v1/oauth2/token", "POST", {
      headers,
      body: new URLSearchParams(form).toString(),
    }),
  );
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

async function userInfo(
  authorization: string | null,
  path = "v1/identity/openidconnect/userinfo",
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await route.GET(
    loopbackRequest(`/api/mock/${path}`, "GET", {
      headers: authorization ? { authorization } : {},
    }),
  );
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

/** A whole login: consent, exchange, the access token. */
async function signIn(userId = AVERY, scope = "openid profile email") {
  const { verifier, challenge } = pkcePair();
  const code = await codeFor(
    authParams({
      scope,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }),
    userId,
  );
  const minted = await exchange({
    grant_type: "authorization_code",
    code,
    redirect_uri: CLIENT_A.redirect_uris[0] ?? "",
    code_verifier: verifier,
  });
  expect(minted.status).toBe(200);
  return String(minted.body.access_token);
}

async function merchantToken(): Promise<string> {
  const minted = await exchange(
    { grant_type: "client_credentials" },
    `Basic ${Buffer.from("any-id:any-secret").toString("base64")}`,
  );
  expect(minted.status).toBe(200);
  return String(minted.body.access_token);
}

// ─── Authorization requests ─────────────────────────────────────────────────

describe("authorization request validation", () => {
  it("accepts PayPal's documented request, with its scopes in canonical order", () => {
    const { challenge } = pkcePair();
    const result = login.validateAuthorizationRequest(
      authParams({
        scope: "email openid https://uri.paypal.com/services/paypalattributes",
        code_challenge: challenge,
        code_challenge_method: "S256",
      }),
    );
    expect(result.kind).toBe("valid");
    if (result.kind !== "valid") return;
    expect(result.request.scopes).toEqual([
      "openid",
      "email",
      "https://uri.paypal.com/services/paypalattributes",
    ]);
    expect(result.request.state).toBe("state-123");
    expect(result.request.codeChallenge).toBe(challenge);
  });

  it.each([
    ["missing", { client_id: undefined }],
    ["empty", { client_id: "" }],
    ["unknown", { client_id: "nobody" }],
    ["another app's id with this app's URI", { client_id: CLIENT_B.client_id }],
  ])(
    "boundary: a %s client id is an error page, never a redirect",
    (_label, override) => {
      const result = login.validateAuthorizationRequest(authParams(override));
      expect(result.kind).toBe("page-error");
      if (result.kind !== "page-error") return;
      expect(result.error.kind).toBe(
        override.client_id === CLIENT_B.client_id
          ? "invalid_redirect_uri"
          : "invalid_client",
      );
    },
  );

  it.each([
    ["missing", undefined],
    ["a prefix of a registered URI", "http://127.0.0.1:4100/call"],
    ["a registered URI plus a path", "http://127.0.0.1:4100/callback/evil"],
    ["a trailing slash away", "http://127.0.0.1:4100/callback/"],
    ["on another port", "http://127.0.0.1:4101/callback"],
    ["on another host", "http://evil.example/callback"],
    ["with an extra query", "http://127.0.0.1:4100/callback?x=1"],
  ])(
    "boundary: a redirect URI %s is an error page, never a redirect",
    (_label, redirectUri) => {
      const result = login.validateAuthorizationRequest(
        authParams({ redirect_uri: redirectUri }),
      );
      expect(result).toMatchObject({
        kind: "page-error",
        error: { kind: "invalid_redirect_uri" },
      });
    },
  );

  it("boundary: a parameter sent twice is refused before anything is trusted", () => {
    const result = login.validateAuthorizationRequest({
      ...authParams(),
      redirect_uri: [
        CLIENT_A.redirect_uris[0] ?? "",
        "http://evil.example/callback",
      ],
    });
    expect(result).toMatchObject({
      kind: "page-error",
      error: { kind: "invalid_request" },
    });
  });

  it.each([
    ["token", "token", "unsupported_response_type"],
    ["missing", undefined, "unsupported_response_type"],
  ])(
    "boundary: response_type %s goes back to the app as an error, with the state",
    (_label, responseType, error) => {
      const result = login.validateAuthorizationRequest(
        authParams({ response_type: responseType }),
      );
      expect(result.kind).toBe("redirect-error");
      if (result.kind !== "redirect-error") return;
      const url = new URL(result.redirectTo);
      expect(url.origin + url.pathname).toBe(CLIENT_A.redirect_uris[0]);
      expect(url.searchParams.get("error")).toBe(error);
      expect(url.searchParams.get("state")).toBe("state-123");
      expect(url.searchParams.has("code")).toBe(false);
    },
  );

  it.each([
    ["an unknown scope", "openid payments"],
    ["no openid", "profile email"],
    ["an empty scope", ""],
    ["no scope at all", undefined],
  ])("boundary: %s is invalid_scope at the app", (_label, scope) => {
    const result = login.validateAuthorizationRequest(authParams({ scope }));
    expect(result).toMatchObject({
      kind: "redirect-error",
      error: "invalid_scope",
    });
  });

  it.each([
    [
      "the plain method",
      { code_challenge: pkcePair().challenge, code_challenge_method: "plain" },
    ],
    [
      "a challenge with no method",
      {
        code_challenge: pkcePair().challenge,
        code_challenge_method: undefined,
      },
    ],
    ["a method with no challenge", { code_challenge_method: "S256" }],
    [
      "a challenge that is not 43 base64url characters",
      { code_challenge: "too-short", code_challenge_method: "S256" },
    ],
  ])("boundary: %s is invalid_request at the app", (_label, override) => {
    const result = login.validateAuthorizationRequest(authParams(override));
    expect(result).toMatchObject({
      kind: "redirect-error",
      error: "invalid_request",
    });
  });

  it("boundary: absent state is accepted and not echoed", () => {
    const result = login.validateAuthorizationRequest(
      authParams({ state: undefined, response_type: "token" }),
    );
    expect(result.kind).toBe("redirect-error");
    if (result.kind !== "redirect-error") return;
    expect(new URL(result.redirectTo).searchParams.has("state")).toBe(false);
  });
});

describe("the login client registry", () => {
  it("is unconfigured, not an error, when the variable is unset or blank", () => {
    for (const value of [undefined, "", "   "]) {
      if (value === undefined) delete process.env[ENV];
      else process.env[ENV] = value;
      expect(login.loginClients()).toEqual({ kind: "unconfigured" });
      expect(login.validateAuthorizationRequest(authParams())).toMatchObject({
        kind: "page-error",
        error: { kind: "unconfigured" },
      });
    }
  });

  it.each([
    ["not JSON", "{nope", /not valid JSON/],
    ["an object", "{}", /JSON array/],
    ["an empty list", "[]", /at least one client/],
    [
      "an unknown key",
      JSON.stringify([{ ...CLIENT_A, scopes: ["openid"] }]),
      /unknown key "scopes"/,
    ],
    [
      "an empty secret",
      JSON.stringify([{ ...CLIENT_A, client_secret: " " }]),
      /client_secret/,
    ],
    [
      "no redirect URIs",
      JSON.stringify([{ ...CLIENT_A, redirect_uris: [] }]),
      /redirect_uris/,
    ],
    [
      "a relative redirect URI",
      JSON.stringify([{ ...CLIENT_A, redirect_uris: ["/callback"] }]),
      /not an absolute URL/,
    ],
    [
      "a redirect URI with a fragment",
      JSON.stringify([{ ...CLIENT_A, redirect_uris: ["http://a.test/cb#x"] }]),
      /fragment/,
    ],
    [
      "a non-http redirect URI",
      JSON.stringify([{ ...CLIENT_A, redirect_uris: ["javascript:alert(1)"] }]),
      /http or https/,
    ],
    ["the same client twice", JSON.stringify([CLIENT_A, CLIENT_A]), /twice/],
    [
      "more than twenty clients",
      JSON.stringify(
        Array.from({ length: 21 }, (_, i) => ({
          ...CLIENT_A,
          client_id: `c${i}`,
        })),
      ),
      /limit is 20/,
    ],
  ])("boundary: refuses %s, naming the problem", (_label, value, problem) => {
    process.env[ENV] = value;
    const registry = login.loginClients();
    expect(registry.kind).toBe("invalid");
    if (registry.kind !== "invalid") return;
    expect(registry.problem).toMatch(problem);
  });
});

// ─── Consent ────────────────────────────────────────────────────────────────

describe("consent: approval and denial", () => {
  it("approval returns to the registered URI with a code, the granted scope and the state", async () => {
    const landed = await approve(authParams());
    expect(landed.origin + landed.pathname).toBe(CLIENT_A.redirect_uris[0]);
    expect(landed.searchParams.get("code")).toMatch(/^C21AA-OFFLINE-/);
    expect(landed.searchParams.get("scope")).toBe("openid profile email");
    expect(landed.searchParams.get("state")).toBe("state-123");
  });

  it("boundary: approval without a state echoes none", async () => {
    const landed = await approve(authParams({ state: undefined }));
    expect(landed.searchParams.has("state")).toBe(false);
    expect(landed.searchParams.get("code")).toBeTruthy();
  });

  it("keeps a registered redirect URI's own query", async () => {
    const landed = await approve(
      authParams({ redirect_uri: CLIENT_A.redirect_uris[1] }),
    );
    expect(landed.searchParams.get("keep")).toBe("1");
    expect(landed.searchParams.get("code")).toBeTruthy();
  });

  it("denial returns access_denied with the state, and no code", async () => {
    const result = await actions.denyLoginAction(authParams());
    expect(result.success).toBe(true);
    const landed = new URL(result.redirectUrl ?? "");
    expect(landed.searchParams.get("error")).toBe("access_denied");
    expect(landed.searchParams.get("state")).toBe("state-123");
    expect(landed.searchParams.has("code")).toBe(false);
  });

  it.each([
    [
      "an unregistered redirect URI",
      { redirect_uri: "http://evil.example/cb" },
    ],
    ["an unknown client", { client_id: "nobody" }],
  ])(
    "boundary: a tampered request with %s is refused with no URL to follow",
    async (_label, override) => {
      for (const result of [
        await actions.approveLoginAction(authParams(override), AVERY),
        await actions.denyLoginAction(authParams(override)),
      ]) {
        expect(result.success).toBe(false);
        expect(result.redirectUrl).toBeUndefined();
      }
    },
  );

  it.each([
    ["not an object", "client_id=login-app-a"],
    ["a non-string value", { ...authParams(), state: 7 }],
    ["null", null],
  ])("boundary: params that are %s are refused", async (_label, params) => {
    const result = await actions.approveLoginAction(params, AVERY);
    expect(result).toMatchObject({ success: false });
  });

  it.each([
    ["an identity that does not exist", "emulator-user-nobody"],
    ["no identity", undefined],
    ["a non-string identity", 42],
  ])("boundary: approving as %s mints nothing", async (_label, userId) => {
    const result = await actions.approveLoginAction(authParams(), userId);
    expect(result.success).toBe(false);
    expect(result.redirectUrl).toBeUndefined();
  });

  it("a request that fails a later rule goes back to the app instead of minting a code", async () => {
    const result = await actions.approveLoginAction(
      authParams({ scope: "openid payments" }),
      AVERY,
    );
    expect(result.success).toBe(true);
    const landed = new URL(result.redirectUrl ?? "");
    expect(landed.searchParams.get("error")).toBe("invalid_scope");
    expect(landed.searchParams.has("code")).toBe(false);
  });

  it.each([
    ["a tunnelled Host", { host: "abc.trycloudflare.com" }],
    ["a Cloudflare edge header", { host: "localhost:2999", "cf-ray": "1" }],
    [
      "a cross-origin page",
      { host: "localhost:2999", origin: "https://evil.example" },
    ],
  ])("boundary: refuses %s", async (_label, headers) => {
    requestHeaders = headers;
    await expect(
      actions.approveLoginAction(authParams(), AVERY),
    ).rejects.toThrow();
    await expect(actions.denyLoginAction(authParams())).rejects.toThrow();
  });
});

// ─── Code exchange ──────────────────────────────────────────────────────────

describe("code exchange: grant_type=authorization_code", () => {
  it("redeems a PKCE-bound code for PayPal's token shape", async () => {
    const { verifier, challenge } = pkcePair();
    const code = await codeFor(
      authParams({ code_challenge: challenge, code_challenge_method: "S256" }),
    );
    const res = await exchange({
      grant_type: "authorization_code",
      code,
      redirect_uri: CLIENT_A.redirect_uris[0] ?? "",
      code_verifier: verifier,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      scope: "openid profile email",
      access_token: expect.stringMatching(/^A21AA-LOGIN-OFFLINE-/),
      token_type: "Bearer",
      expires_in: 28800,
      refresh_token: expect.stringMatching(/^R23AA-LOGIN-OFFLINE-/),
      nonce: expect.any(String),
    });
  });

  it("redeems PayPal's documented exchange: grant_type and code only, no PKCE, no redirect_uri", async () => {
    const code = await codeFor(authParams({ state: undefined }));
    const res = await exchange({ grant_type: "authorization_code", code });
    expect(res.status).toBe(200);
    expect(res.body.token_type).toBe("Bearer");
  });

  it.each([
    ["no Authorization header", null],
    ["an unknown client", basic({ client_id: "nobody", client_secret: "x" })],
    [
      "client A with a wrong secret",
      basic({ client_id: CLIENT_A.client_id, client_secret: "wrong" }),
    ],
    [
      "client A with a secret that is a prefix of the real one",
      basic({ client_id: CLIENT_A.client_id, client_secret: "login-secret" }),
    ],
  ])("boundary: %s is 401 invalid_client", async (_label, authorization) => {
    const code = await codeFor(authParams());
    const res = await exchange(
      { grant_type: "authorization_code", code },
      authorization,
    );
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("invalid_client");
  });

  it("boundary: no registered client names the variable to set", async () => {
    process.env[ENV] = "";
    const res = await exchange({ grant_type: "authorization_code", code: "x" });
    expect(res.status).toBe(401);
    expect(String(res.body.error_description)).toContain(ENV);
  });

  it.each([
    ["missing", {}, "invalid_request"],
    ["empty", { code: "" }, "invalid_request"],
    ["unknown", { code: "C21AA-OFFLINE-never-issued" }, "invalid_grant"],
  ])("boundary: a %s code is %s", async (_label, form, error) => {
    const res = await exchange({ grant_type: "authorization_code", ...form });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(error);
  });

  it("boundary: an expired code is invalid_grant, one second past its ten minutes", async () => {
    const code = await codeFor(authParams());
    const issuedAt = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(
      issuedAt + (login.AUTHORIZATION_CODE_TTL_SECONDS + 1) * 1000,
    );
    const res = await exchange({ grant_type: "authorization_code", code });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_grant");
    expect(String(res.body.error_description)).toMatch(/expired/);
  });

  it("boundary: a code one second before expiry still redeems", async () => {
    const code = await codeFor(authParams());
    const issuedAt = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(
      issuedAt + (login.AUTHORIZATION_CODE_TTL_SECONDS - 1) * 1000,
    );
    const res = await exchange({ grant_type: "authorization_code", code });
    expect(res.status).toBe(200);
  });

  it("boundary: a reused code is refused, and the token it issued is revoked", async () => {
    const code = await codeFor(authParams());
    const first = await exchange({ grant_type: "authorization_code", code });
    expect(first.status).toBe(200);
    const bearer = `Bearer ${String(first.body.access_token)}`;
    expect((await userInfo(bearer)).status).toBe(200);

    const second = await exchange({ grant_type: "authorization_code", code });
    expect(second.status).toBe(400);
    expect(second.body.error).toBe("invalid_grant");
    expect((await userInfo(bearer)).status).toBe(401);
  });

  it("boundary: concurrent redemption of one code succeeds exactly once", async () => {
    const code = await codeFor(authParams());
    const answers = await Promise.all(
      Array.from({ length: 6 }, () =>
        exchange({ grant_type: "authorization_code", code }),
      ),
    );
    expect(answers.filter((a) => a.status === 200)).toHaveLength(1);
    for (const refused of answers.filter((a) => a.status !== 200)) {
      expect(refused.status).toBe(400);
      expect(refused.body.error).toBe("invalid_grant");
    }
  });

  it("isolation: one client cannot redeem another client's code, and the attempt spends it", async () => {
    const code = await codeFor(authParams());
    const stolen = await exchange(
      { grant_type: "authorization_code", code },
      basic(CLIENT_B),
    );
    expect(stolen.status).toBe(400);
    expect(stolen.body.error).toBe("invalid_grant");
    expect(String(stolen.body.error_description)).toMatch(/different client/);

    const owner = await exchange({ grant_type: "authorization_code", code });
    expect(owner.status).toBe(400);
    expect(owner.body.error).toBe("invalid_grant");
  });

  it.each([
    ["another registered URI of the same client", CLIENT_A.redirect_uris[1]],
    ["an unregistered URI", "http://evil.example/callback"],
  ])(
    "boundary: redirect_uri set to %s is invalid_grant",
    async (_label, redirectUri) => {
      const code = await codeFor(authParams());
      const res = await exchange({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri ?? "",
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_grant");
    },
  );

  it("boundary: an empty redirect_uri or code_verifier is invalid_request", async () => {
    const forms: Record<string, string>[] = [
      { redirect_uri: "" },
      { code_verifier: "" },
    ];
    for (const form of forms) {
      const code = await codeFor(authParams());
      const res = await exchange({
        grant_type: "authorization_code",
        code,
        ...form,
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("invalid_request");
    }
  });

  it.each([
    ["no code_verifier", undefined, "invalid_grant"],
    ["the wrong code_verifier", pkcePair().verifier, "invalid_grant"],
    [
      "a code_verifier shorter than 43 characters",
      "a".repeat(42),
      "invalid_request",
    ],
    [
      "a code_verifier longer than 128 characters",
      "a".repeat(129),
      "invalid_request",
    ],
  ])(
    "boundary: a code bound to a challenge with %s is %s",
    async (_label, verifier, error) => {
      const { challenge } = pkcePair();
      const code = await codeFor(
        authParams({
          code_challenge: challenge,
          code_challenge_method: "S256",
        }),
      );
      const res = await exchange({
        grant_type: "authorization_code",
        code,
        ...(verifier === undefined ? {} : { code_verifier: verifier }),
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe(error);
    },
  );

  it("boundary: a code_verifier exactly 128 characters long is accepted", async () => {
    const verifier = "A".repeat(128);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const code = await codeFor(
      authParams({ code_challenge: challenge, code_challenge_method: "S256" }),
    );
    const res = await exchange({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
    });
    expect(res.status).toBe(200);
  });

  it("boundary: a code_verifier for a code bound to no challenge is refused (downgrade)", async () => {
    const code = await codeFor(authParams());
    const res = await exchange({
      grant_type: "authorization_code",
      code,
      code_verifier: pkcePair().verifier,
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_grant");
  });

  it("boundary: the refresh grant is not served", async () => {
    const res = await exchange({
      grant_type: "refresh_token",
      refresh_token: "R23AA-LOGIN-OFFLINE-anything",
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("unsupported_grant_type");
  });
});

// ─── User info ──────────────────────────────────────────────────────────────

describe("user info", () => {
  it("serves the same body on both documented paths, with user_id equal to sub", async () => {
    const bearer = `Bearer ${await signIn()}`;
    const openid = await userInfo(bearer);
    const oauth2 = await userInfo(bearer, "v1/identity/oauth2/userinfo");
    const withSchema = await userInfo(
      bearer,
      "v1/identity/openidconnect/userinfo?schema=openid",
    );
    expect(openid.status).toBe(200);
    expect(oauth2.body).toEqual(openid.body);
    expect(withSchema.body).toEqual(openid.body);
    expect(openid.body).toEqual({
      user_id: AVERY,
      sub: AVERY,
      name: "Avery Moss",
      given_name: "Avery",
      family_name: "Moss",
      email: "avery.moss@example.com",
      email_verified: true,
    });
  });

  it("boundary: openid alone shares the identifiers and nothing else", async () => {
    const bearer = `Bearer ${await signIn(AVERY, "openid")}`;
    expect((await userInfo(bearer)).body).toEqual({
      user_id: AVERY,
      sub: AVERY,
    });
  });

  it("shares address and account attributes only when their scopes were granted", async () => {
    const bearer = `Bearer ${await signIn(
      BLAKE,
      "openid address https://uri.paypal.com/services/paypalattributes",
    )}`;
    const body = (await userInfo(bearer)).body;
    expect(body).toMatchObject({
      user_id: BLAKE,
      sub: BLAKE,
      verified_account: true,
      account_type: "BUSINESS",
      address: { country: "GB" },
    });
    expect(body.email).toBeUndefined();
    expect(body.name).toBeUndefined();
  });

  it("a repeat login as one identity yields the same id; another identity a different one", async () => {
    const first = (await userInfo(`Bearer ${await signIn(AVERY)}`)).body;
    const again = (await userInfo(`Bearer ${await signIn(AVERY)}`)).body;
    const other = (await userInfo(`Bearer ${await signIn(BLAKE)}`)).body;
    expect(again.user_id).toBe(first.user_id);
    expect(again.sub).toBe(first.sub);
    expect(other.user_id).not.toBe(first.user_id);
  });

  it.each([
    ["no Authorization header", null, 401, "AUTHENTICATION_FAILURE"],
    [
      "a token never issued",
      "Bearer A21AA-LOGIN-OFFLINE-nope",
      401,
      "invalid_token",
    ],
    ["Basic credentials", basic(CLIENT_A), 401, "invalid_client"],
  ])(
    "boundary: %s is refused",
    async (_label, authorization, status, error) => {
      const res = await userInfo(authorization);
      expect(res.status).toBe(status);
      expect(res.body.error ?? res.body.name).toBe(error);
    },
  );

  it("boundary: an expired login token is 401, one second past eight hours", async () => {
    const bearer = `Bearer ${await signIn()}`;
    const mintedAt = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(
      mintedAt + (login.LOGIN_TOKEN_TTL_SECONDS + 1) * 1000,
    );
    const res = await userInfo(bearer);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("invalid_token");
  });

  it("isolation: a merchant client-credentials token identifies no one", async () => {
    const res = await userInfo(`Bearer ${await merchantToken()}`);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("insufficient_scope");
    expect(res.body.user_id).toBeUndefined();
  });
});

// ─── Isolation and regression ───────────────────────────────────────────────

const ORDER = {
  intent: "CAPTURE",
  purchase_units: [{ amount: { currency_code: "USD", value: "12.00" } }],
};

async function createOrder(authorization: string): Promise<Response> {
  return route.POST(
    loopbackRequest("/api/mock/v2/checkout/orders", "POST", {
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify(ORDER),
    }),
  );
}

describe("token isolation", () => {
  it("a login token is refused on a payment route with PayPal's 403 NOT_AUTHORIZED", async () => {
    const bearer = `Bearer ${await signIn()}`;
    const created = await createOrder(bearer);
    expect(created.status).toBe(403);
    expect(await created.json()).toMatchObject({
      name: "NOT_AUTHORIZED",
      details: [{ issue: "PERMISSION_DENIED" }],
    });
    const read = await route.GET(
      loopbackRequest("/api/mock/v1/reporting/balances", "GET", {
        headers: { authorization: bearer },
      }),
    );
    expect(read.status).toBe(403);
  });

  it("regression: a merchant token still creates an order", async () => {
    const created = await createOrder(`Bearer ${await merchantToken()}`);
    expect(created.status).toBe(201);
  });

  it("regression: client_credentials still accepts any non-empty pair and the expires_in knob", async () => {
    const res = await exchange(
      { grant_type: "client_credentials", expires_in: "5" },
      `Basic ${Buffer.from("anything:at-all").toString("base64")}`,
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      token_type: "Bearer",
      expires_in: 5,
      app_id: "APP-PAYPAL-EMULATOR-OFFLINE",
    });
    expect(res.body.refresh_token).toBeUndefined();
  });
});

describe("local-only gates on the login routes", () => {
  it.each([
    ["POST", "v1/oauth2/token"],
    ["GET", "v1/identity/openidconnect/userinfo"],
    ["GET", "v1/identity/oauth2/userinfo"],
  ] as const)(
    "boundary: %s /%s refuses a non-loopback Host and a Cloudflare edge header",
    async (method, path) => {
      const tunnelled: Record<string, string>[] = [
        { host: "abc.trycloudflare.com" },
        { host: "localhost:2999", "cf-connecting-ip": "203.0.113.9" },
      ];
      for (const headers of tunnelled) {
        const request = new Request(`http://localhost:2999/api/mock/${path}`, {
          method,
          headers: {
            ...headers,
            "content-type": "application/x-www-form-urlencoded",
          },
          ...(method === "POST"
            ? { body: "grant_type=authorization_code" }
            : {}),
        });
        const res =
          method === "POST"
            ? await route.POST(request)
            : await route.GET(request);
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({
          name: "PAYPAL_EMULATOR_FORBIDDEN_HOST",
        });
      }
    },
  );

  it("boundary: a cross-origin page cannot redeem a code", async () => {
    const code = await codeFor(authParams());
    const res = await route.POST(
      loopbackRequest("/api/mock/v1/oauth2/token", "POST", {
        headers: {
          authorization: basic(CLIENT_A),
          origin: "https://evil.example",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
        }).toString(),
      }),
    );
    expect(res.status).toBe(403);
    // The refusal came before the body was read, so the code is still good.
    const owner = await exchange({ grant_type: "authorization_code", code });
    expect(owner.status).toBe(200);
  });
});
