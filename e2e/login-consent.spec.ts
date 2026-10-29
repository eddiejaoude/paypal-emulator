import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { test, expect } from "./support/coverage-fixture";
import { MOCK } from "./support/api";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { focusByTab } from "./support/focus";
import {
  E2E_LOGIN_CALLBACK,
  E2E_LOGIN_CLIENT,
  E2E_LOGIN_ORIGIN,
} from "./support/login";
import { LOGIN_CALLBACK_PORT } from "./support/ports";

/**
 * The mock Log in with PayPal consent page (#983), driven the way a browser
 * meets it: an app sends the browser to `/connect`, the developer picks a
 * synthetic identity and approves or denies, and the browser lands back on
 * the app's callback. The app here is the test: a listener this file starts
 * on the registered callback's port (e2e/support/login.ts) answers the
 * landing, and the spec then exchanges the code and reads user info exactly
 * as a server would. A real listener rather than a Playwright route, because
 * a route never sees the far end of a redirect, and an OAuth error on
 * `/connect` reaches the app by a server redirect.
 *
 * Every request the browser makes is held to loopback: anything else is
 * aborted and fails the test, which is "works with non-local network access
 * blocked" for this half of the flow.
 *
 * @action approveLoginAction
 * @action denyLoginAction
 */

const BASIC = `Basic ${Buffer.from(
  `${E2E_LOGIN_CLIENT.client_id}:${E2E_LOGIN_CLIENT.client_secret}`,
).toString("base64")}`;

function isLoopback(url: string): boolean {
  const { hostname } = new URL(url);
  return (
    hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"
  );
}

/**
 * Abort every non-loopback request; returns the list of aborted URLs, which a
 * test expects to stay empty.
 */
async function holdToLoopback(context: BrowserContext): Promise<string[]> {
  const blocked: string[] = [];
  await context.route(
    (url) => !isLoopback(url.toString()),
    async (route) => {
      blocked.push(route.request().url());
      await route.abort("internetdisconnected");
    },
  );
  return blocked;
}

/** The app: its callback page, and nothing else. */
function startApp(): Promise<Server> {
  const callbackPath = new URL(E2E_LOGIN_CALLBACK).pathname;
  const app = createServer((req, res) => {
    const path = new URL(req.url ?? "/", E2E_LOGIN_ORIGIN).pathname;
    if (req.method === "GET" && path === callbackPath) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!doctype html><title>App callback</title><main><h1>App callback</h1></main>",
      );
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not the app's callback");
  });
  const listening = Promise.withResolvers<Server>();
  app.once("error", (err) => listening.reject(err));
  app.listen(LOGIN_CALLBACK_PORT, "127.0.0.1", () => listening.resolve(app));
  return listening.promise;
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
}

function connectUrl(
  overrides: Record<string, string | undefined> = {},
): string {
  const params = new URLSearchParams();
  const all: Record<string, string | undefined> = {
    flowEntry: "static",
    client_id: E2E_LOGIN_CLIENT.client_id,
    response_type: "code",
    scope: "openid profile email",
    redirect_uri: E2E_LOGIN_CALLBACK,
    state: "e2e-state",
    ...overrides,
  };
  for (const [key, value] of Object.entries(all)) {
    if (value !== undefined) params.set(key, value);
  }
  return `/connect?${params.toString()}`;
}

/** Where the browser landed, once it has left PayPal Emulator. */
async function landedOnCallback(page: Page): Promise<URL> {
  await page.waitForURL(`${E2E_LOGIN_CALLBACK}**`);
  return new URL(page.url());
}

async function exchange(
  request: APIRequestContext,
  form: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await request.post(`${MOCK}/v1/oauth2/token`, {
    headers: { Authorization: BASIC },
    form,
  });
  return {
    status: res.status(),
    body: (await res.json()) as Record<string, unknown>,
  };
}

test.describe("Log in with PayPal consent page", () => {
  let app: Server;

  test.beforeAll(async () => {
    app = await startApp();
  });

  test.afterAll(async () => {
    const closed = Promise.withResolvers<void>();
    app.close(() => closed.resolve());
    app.closeAllConnections();
    await closed.promise;
  });

  test("approve: the chosen identity comes back as a code that exchanges for that identity", async ({
    page,
    context,
    request,
  }) => {
    const blocked = await holdToLoopback(context);
    const { verifier, challenge } = pkce();
    await page.goto(
      connectUrl({ code_challenge: challenge, code_challenge_method: "S256" }),
    );

    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "Sign in to your app with a synthetic identity",
      }),
    ).toBeVisible();
    await expect(page.getByText("Local mock sign-in")).toBeVisible();
    await expect(page.getByText(E2E_LOGIN_CLIENT.client_id)).toBeVisible();
    // The scopes asked for, in words, and nothing that asks for a password.
    await expect(
      page.getByText("Email address and whether it is verified"),
    ).toBeVisible();
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    await expectNoSeriousA11yViolations(page, "/connect consent");

    await page.getByRole("radio", { name: /Blake Okoro/ }).check();
    await page
      .getByRole("button", { name: "Share identity and continue" })
      .click();
    const landed = await landedOnCallback(page);
    expect(landed.searchParams.get("state")).toBe("e2e-state");
    expect(landed.searchParams.get("scope")).toBe("openid profile email");
    const code = landed.searchParams.get("code") ?? "";
    expect(code).toMatch(/^C21AA-OFFLINE-/);

    const minted = await exchange(request, {
      grant_type: "authorization_code",
      code,
      redirect_uri: E2E_LOGIN_CALLBACK,
      code_verifier: verifier,
    });
    expect(minted.status).toBe(200);
    const info = await request.get(
      `${MOCK}/v1/identity/openidconnect/userinfo`,
      {
        headers: {
          Authorization: `Bearer ${String(minted.body.access_token)}`,
        },
      },
    );
    expect(info.status()).toBe(200);
    expect(await info.json()).toMatchObject({
      user_id: "emulator-user-blake",
      sub: "emulator-user-blake",
      email: "blake.okoro@example.com",
    });

    // The code is single-use: the same exchange a second time is refused.
    const again = await exchange(request, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
    });
    expect(again.status).toBe(400);
    expect(again.body.error).toBe("invalid_grant");
    expect(blocked).toEqual([]);
  });

  test("deny: the browser returns with access_denied and the state, and no code", async ({
    page,
    context,
  }) => {
    const blocked = await holdToLoopback(context);
    await page.goto(connectUrl());
    await page.getByRole("button", { name: "Deny and return to app" }).click();
    const landed = await landedOnCallback(page);
    expect(landed.searchParams.get("error")).toBe("access_denied");
    expect(landed.searchParams.get("state")).toBe("e2e-state");
    expect(landed.searchParams.has("code")).toBe(false);
    expect(blocked).toEqual([]);
  });

  for (const choice of [
    "Share identity and continue",
    "Deny and return to app",
  ]) {
    test(`under the enforced CSP: "${choice}" runs its Server Action and reaches the app's callback with nothing refused`, async ({
      page,
      context,
    }) => {
      // proxy.ts enforces a nonce-only script-src and `form-action 'self'`
      // (#1170). The consent page has to hydrate under it, run its Server
      // Action, and leave for the app's origin by `window.location.assign`,
      // which no directive governs. Chromium writes every refusal to the
      // console, as e2e/csp.spec.ts reads it.
      const refusals: string[] = [];
      page.on("console", (msg) => {
        if (/Content Security Policy/i.test(msg.text())) {
          refusals.push(msg.text());
        }
      });
      const blocked = await holdToLoopback(context);
      const res = await page.goto(connectUrl());
      const policy = res?.headers()["content-security-policy"] ?? "";
      expect(policy).toMatch(/script-src [^;]*'nonce-[^']+'/);
      expect(policy).toContain("form-action 'self'");
      await page.waitForFunction(() => "next" in window);

      await page.getByRole("button", { name: choice }).click();
      const landed = await landedOnCallback(page);
      expect(
        landed.searchParams.has(
          choice === "Deny and return to app" ? "error" : "code",
        ),
      ).toBe(true);
      expect(refusals).toEqual([]);
      expect(blocked).toEqual([]);
    });
  }

  test("keyboard only: reach the identities, change the choice, approve; and deny by keyboard", async ({
    page,
    context,
  }) => {
    await holdToLoopback(context);
    await page.goto(connectUrl({ state: undefined }));

    const avery = page.getByRole("radio", { name: /Avery Moss/ });
    await focusByTab(page, avery);
    await expect(avery).toBeFocused();
    await expect(avery).toBeChecked();
    // Arrow keys move through a radio group, as they do in every browser.
    await page.keyboard.press("ArrowDown");
    const blake = page.getByRole("radio", { name: /Blake Okoro/ });
    await expect(blake).toBeFocused();
    await expect(blake).toBeChecked();

    const share = page.getByRole("button", {
      name: "Share identity and continue",
    });
    await page.keyboard.press("Tab");
    await expect(share).toBeFocused();
    // The focus indicator is drawn, not left to the browser's whim.
    await expect(share).toHaveCSS("outline-style", "solid");
    await page.keyboard.press("Enter");
    const approved = await landedOnCallback(page);
    expect(approved.searchParams.get("code")).toBeTruthy();
    // No state was sent, so none comes back.
    expect(approved.searchParams.has("state")).toBe(false);

    await page.goto(connectUrl());
    const deny = page.getByRole("button", { name: "Deny and return to app" });
    await focusByTab(page, deny);
    await page.keyboard.press("Enter");
    const denied = await landedOnCallback(page);
    expect(denied.searchParams.get("error")).toBe("access_denied");
  });

  test("error: a consent that cannot reach PayPal Emulator says so, takes focus, and a retry by keyboard succeeds", async ({
    page,
    context,
  }) => {
    await holdToLoopback(context);
    await page.goto(connectUrl());
    const share = page.getByRole("button", {
      name: "Share identity and continue",
    });
    await expect(share).toBeEnabled();

    // The Server Action is a POST to this same page; fail it at the network,
    // as a stopped PayPal Emulator would. The matcher is held, not repeated:
    // `unroute` matches a function by identity, so a lookalike removes nothing
    // and the retry below would be refused too.
    const consentPage = (url: URL) => url.pathname === "/connect";
    await page.route(consentPage, async (route) => {
      if (route.request().method() === "POST") {
        await route.abort("connectionrefused");
        return;
      }
      await route.continue();
    });
    await focusByTab(page, share);
    await page.keyboard.press("Enter");
    // Scoped to the page's own landmark: Next's route announcer is an alert too.
    const alert = page.getByRole("main").getByRole("alert");
    await expect(alert).toContainText("Sign-in could not continue");
    await expect(alert).toContainText("nothing was sent to your app");
    await expect(alert).toBeFocused();
    await expect(page).toHaveURL(/\/connect\?/);
    await expectNoSeriousA11yViolations(
      page,
      "/connect after a failed consent",
    );

    await page.unroute(consentPage);
    await focusByTab(page, share);
    await page.keyboard.press("Enter");
    const landed = await landedOnCallback(page);
    expect(landed.searchParams.get("code")).toBeTruthy();
  });

  test("error: an unregistered redirect URI is an error page, never a redirect", async ({
    page,
    context,
  }) => {
    const blocked = await holdToLoopback(context);
    const callbacks: string[] = [];
    page.on("request", (req) => {
      if (
        !isLoopback(req.url()) ||
        req.url().startsWith(`${E2E_LOGIN_ORIGIN}/`)
      ) {
        callbacks.push(req.url());
      }
    });
    await page.goto(
      connectUrl({ redirect_uri: `${E2E_LOGIN_ORIGIN}/not-registered` }),
    );
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "This sign-in request's return address is not registered",
      }),
    ).toBeVisible();
    await expect(
      page.getByText("Nothing was sent back to the app"),
    ).toBeVisible();
    await expect(page.getByRole("button")).toHaveCount(0);
    await expectNoSeriousA11yViolations(page, "/connect unregistered redirect");
    // The only control is the way to the guide, and the keyboard reaches it.
    const guide = page.getByRole("link", {
      name: "Read the Log in with PayPal guide",
    });
    await focusByTab(page, guide);
    await expect(guide).toBeFocused();
    expect(callbacks).toEqual([]);
    expect(blocked).toEqual([]);
  });

  test("error: an unknown client is an error page", async ({ page }) => {
    await page.goto(connectUrl({ client_id: "not-registered" }));
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "This sign-in request names an unknown app",
      }),
    ).toBeVisible();
    await expect(page).toHaveURL(/\/connect\?/);
  });

  test("error: an unsupported scope goes back to the app as invalid_scope, with the state", async ({
    page,
    context,
  }) => {
    await holdToLoopback(context);
    await page.goto(connectUrl({ scope: "openid payments" }));
    const landed = await landedOnCallback(page);
    expect(landed.searchParams.get("error")).toBe("invalid_scope");
    expect(landed.searchParams.get("state")).toBe("e2e-state");
    expect(landed.searchParams.has("code")).toBe(false);
  });

  test("a login token is refused on a payment route", async ({
    page,
    context,
    request,
  }) => {
    await holdToLoopback(context);
    await page.goto(connectUrl());
    await page
      .getByRole("button", { name: "Share identity and continue" })
      .click();
    const code = (await landedOnCallback(page)).searchParams.get("code") ?? "";
    const minted = await exchange(request, {
      grant_type: "authorization_code",
      code,
    });
    const order = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: { Authorization: `Bearer ${String(minted.body.access_token)}` },
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "9.00" } }],
      },
    });
    expect(order.status()).toBe(403);
    expect(await order.json()).toMatchObject({ name: "NOT_AUTHORIZED" });
  });
});
