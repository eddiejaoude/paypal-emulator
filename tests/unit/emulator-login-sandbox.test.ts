/**
 * The mock Log in with PayPal provider is offline only (#983): on the PayPal
 * sandbox target the token exchange and user info answer the emulator's own
 * 409, and the consent page's actions refuse, so a synthetic identity can
 * never be minted while PayPal Emulator shows real PayPal data. The consent
 * page's own refusal is in e2e/sandbox-mode.spec.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import type * as RouteModule from "@/app/api/mock/[...path]/route";
import type * as LoginActions from "@/app/actions/login";

const ENV = "PAYPAL_EMULATOR_LOGIN_CLIENTS";
const CLIENT = {
  client_id: "login-app-sandbox",
  client_secret: "login-secret-sandbox",
  redirect_uris: ["http://127.0.0.1:4300/callback"],
};
const previousRegistry = process.env[ENV];
process.env[ENV] = JSON.stringify([CLIENT]);

tempDataDir("emulator-login-sandbox", {
  environment: "sandbox",
  credentials: true,
  noForwardUrl: true,
});

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "localhost:2999" }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

let route: typeof RouteModule;
let actions: typeof LoginActions;

// Imported after tempDataDir, as tests/unit/emulator-login.test.ts does.
beforeAll(async () => {
  route = await import("@/app/api/mock/[...path]/route");
  actions = await import("@/app/actions/login");
});

afterAll(() => {
  if (previousRegistry === undefined) delete process.env[ENV];
  else process.env[ENV] = previousRegistry;
});

const PARAMS = {
  client_id: CLIENT.client_id,
  response_type: "code",
  scope: "openid email",
  redirect_uri: CLIENT.redirect_uris[0] ?? "",
  state: "s",
};

describe("Log in with PayPal on the sandbox target", () => {
  it("the code exchange answers the emulator's 409, not a token", async () => {
    const res = await route.POST(
      loopbackRequest("/api/mock/v1/oauth2/token", "POST", {
        headers: {
          authorization: `Basic ${Buffer.from(`${CLIENT.client_id}:${CLIENT.client_secret}`).toString("base64")}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=authorization_code&code=C21AA-OFFLINE-x",
      }),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_LOCAL_EMULATOR_DISABLED",
    });
  });

  it.each([
    "v1/identity/openidconnect/userinfo",
    "v1/identity/oauth2/userinfo",
  ])("GET /%s answers the emulator's 409", async (path) => {
    const res = await route.GET(
      loopbackRequest(`/api/mock/${path}`, "GET", {
        headers: { authorization: "Bearer A21AA-LOGIN-OFFLINE-x" },
      }),
    );
    expect(res.status).toBe(409);
  });

  it("the consent actions refuse, and mint nothing", async () => {
    for (const result of [
      await actions.approveLoginAction(PARAMS, "emulator-user-avery"),
      await actions.denyLoginAction(PARAMS),
    ]) {
      expect(result.success).toBe(false);
      expect(result.redirectUrl).toBeUndefined();
      expect(result.error).toMatch(/offline only/);
    }
  });
});
