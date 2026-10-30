import {
  expect,
  test as base,
  type Locator,
  type Page,
} from "@playwright/test";

import {
  CALLBACK_URL,
  DEMO_URL,
  PAYPAL_EMULATOR_URL,
} from "../support/servers";

/**
 * Log in with PayPal end to end: this example's Better Auth server against the
 * real PayPal Emulator that playwright.config.ts builds and starts. Nothing is
 * mocked and no session is injected: every sign-in goes through the
 * emulator's consent page, the callback, the code exchange and the user-info
 * call, and every assertion about the session reads Better Auth's own
 * /api/auth/get-session with the browser's cookies.
 */

function isLoopback(url: URL): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/**
 * Every test runs with the browser held to loopback: any other request is
 * aborted, recorded, and fails the test once it ends. The two servers run
 * under the same rule (tests/support/loopback-only.mjs). Not named `offline`:
 * that is Playwright's own context option, and reusing it would replace it.
 */
const test = base.extend<{ loopbackOnly: void }>({
  loopbackOnly: [
    async ({ context }, use) => {
      const blocked: string[] = [];
      await context.route(
        (url) => !isLoopback(url),
        async (route) => {
          blocked.push(route.request().url());
          await route.abort("internetdisconnected");
        },
      );
      await use();
      expect(blocked, "requests that tried to leave this machine").toEqual([]);
    },
    { auto: true },
  ],
});

/** The signed-in user's id in this app, or null when signed out. */
async function sessionUserId(page: Page): Promise<string | null> {
  const response = await page.request.get("/api/auth/get-session");
  expect(response.ok()).toBe(true);
  const body: unknown = await response.json();
  if (body === null) return null;
  if (
    typeof body === "object" &&
    "user" in body &&
    typeof body.user === "object" &&
    body.user !== null &&
    "id" in body.user &&
    typeof body.user.id === "string"
  ) {
    return body.user.id;
  }
  throw new Error(`Unexpected session body: ${JSON.stringify(body)}`);
}

function heading(page: Page, name: string): Locator {
  return page.getByRole("heading", { level: 1, name });
}

/** From the signed-out home page to PayPal Emulator's consent page. */
async function startSignIn(page: Page): Promise<void> {
  await expect(heading(page, "You are signed out")).toBeVisible();
  await page.getByRole("button", { name: "Log in with PayPal" }).click();
  await page.waitForURL(
    (url) => url.origin === PAYPAL_EMULATOR_URL && url.pathname === "/connect",
  );
  await expect(
    heading(page, "Sign in to your app with a synthetic identity"),
  ).toBeVisible();
}

/** Choose a synthetic identity on the consent page and share it. */
async function shareIdentity(page: Page, name: string): Promise<void> {
  await page.getByRole("radio", { name: new RegExp(name) }).check();
  await page
    .getByRole("button", { name: "Share identity and continue" })
    .click();
  await expect(heading(page, "You are signed in")).toBeVisible();
  await expect(page).toHaveURL(`${DEMO_URL}/`);
}

async function signInAs(page: Page, name: string): Promise<string> {
  await page.goto("/");
  await startSignIn(page);
  await shareIdentity(page, name);
  const userId = await sessionUserId(page);
  expect(userId).not.toBeNull();
  return userId ?? "";
}

async function logOut(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(heading(page, "You are signed out")).toBeVisible();
  expect(await sessionUserId(page)).toBeNull();
}

async function expectIdentity(
  page: Page,
  values: { name: string; email: string; paypalId: string },
): Promise<void> {
  const main = page.getByRole("main");
  await expect(main.getByRole("term")).toHaveText([
    "Name",
    "Email",
    "PayPal id",
  ]);
  await expect(main.getByRole("definition")).toHaveText([
    values.name,
    values.email,
    values.paypalId,
  ]);
}

/**
 * Press Tab until `target` has focus. Bounded, so a focus order that never
 * reaches it fails here instead of looping.
 */
async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let presses = 0; presses < 20; presses += 1) {
    if (
      await target.evaluate((element) => element === document.activeElement)
    ) {
      return;
    }
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
}

const AVERY = {
  name: "Avery Moss",
  email: "avery.moss@example.com",
  paypalId: "emulator-user-avery",
};
const BLAKE = {
  name: "Blake Okoro",
  email: "blake.okoro@example.com",
  paypalId: "emulator-user-blake",
};

test("signs in through PayPal Emulator, keeps one user per PayPal identity, and signs out", async ({
  page,
}) => {
  await page.goto("/");
  expect(await sessionUserId(page)).toBeNull();
  await startSignIn(page);

  // The consent page names the app that asked and where it will return.
  await expect(page.getByText("nextjs-login-demo")).toBeVisible();
  await expect(page.getByText(CALLBACK_URL)).toBeVisible();

  const callback = page.waitForRequest((request) =>
    request.url().startsWith(`${CALLBACK_URL}?`),
  );
  await shareIdentity(page, AVERY.name);
  const callbackUrl = new URL((await callback).url());
  expect(callbackUrl.searchParams.get("code")).toBeTruthy();
  expect(callbackUrl.searchParams.get("state")).toBeTruthy();

  await expectIdentity(page, AVERY);
  const firstUserId = await sessionUserId(page);
  expect(firstUserId).not.toBeNull();

  await logOut(page);

  // The same synthetic identity again is the same user, not a second one.
  expect(await signInAs(page, AVERY.name)).toBe(firstUserId);
  await expectIdentity(page, AVERY);
  await logOut(page);

  // A different identity is a different user.
  const blakeUserId = await signInAs(page, BLAKE.name);
  expect(blakeUserId).not.toBe(firstUserId);
  await expectIdentity(page, BLAKE);
  await logOut(page);
});

test("a denied consent returns signed out with an error the reader can recover from", async ({
  page,
}) => {
  await page.goto("/");
  await startSignIn(page);
  await page.getByRole("button", { name: "Deny and return to app" }).click();

  await expect(heading(page, "You are signed out")).toBeVisible();
  await expect(page).toHaveURL(/[?&]error=access_denied(&|$)/);
  await expect(
    // Next renders its own empty route announcer with the same role.
    page.getByRole("alert").filter({ hasText: "You chose not to sign in" }),
  ).toContainText("so you are still signed out");
  expect(await sessionUserId(page)).toBeNull();

  // Recover from the same page: the sign-in button is right there.
  await startSignIn(page);
  await shareIdentity(page, AVERY.name);
  await expectIdentity(page, AVERY);
  await expect(
    page.getByRole("alert").filter({ hasText: "You chose not to sign in" }),
  ).toHaveCount(0);
  await logOut(page);
});

test("a sign-in link that was already used returns signed out and asks for a fresh start", async ({
  page,
}) => {
  await page.goto("/");
  await startSignIn(page);
  const callback = page.waitForRequest((request) =>
    request.url().startsWith(`${CALLBACK_URL}?`),
  );
  await shareIdentity(page, AVERY.name);
  const usedCallback = (await callback).url();
  await logOut(page);

  // Replaying the callback, as Back or a bookmarked URL would: the state it
  // carries was spent by the first visit, so Better Auth refuses it.
  await page.goto(usedCallback);
  await expect(heading(page, "You are signed out")).toBeVisible();
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "That sign-in link was already used" }),
  ).toContainText("Start the sign-in again");
  expect(await sessionUserId(page)).toBeNull();

  await startSignIn(page);
  await shareIdentity(page, AVERY.name);
  await logOut(page);
});

test("signs in and out by keyboard alone, with a visible focus style", async ({
  page,
}) => {
  await page.goto("/");

  // The header link first, then the one action on the page.
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Juniper Notes" })).toBeFocused();
  await page.keyboard.press("Tab");
  const signIn = page.getByRole("button", { name: "Log in with PayPal" });
  await expect(signIn).toBeFocused();
  await expect(signIn).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("Enter");

  await page.waitForURL(
    (url) => url.origin === PAYPAL_EMULATOR_URL && url.pathname === "/connect",
  );
  // The radio group takes arrow keys: from the first identity to the second.
  const avery = page.getByRole("radio", { name: new RegExp(AVERY.name) });
  await tabTo(page, avery);
  await page.keyboard.press("ArrowDown");
  await expect(
    page.getByRole("radio", { name: new RegExp(BLAKE.name) }),
  ).toBeChecked();
  await tabTo(
    page,
    page.getByRole("button", { name: "Share identity and continue" }),
  );
  await page.keyboard.press("Enter");

  await expect(heading(page, "You are signed in")).toBeVisible();
  await expectIdentity(page, BLAKE);

  const logOutButton = page.getByRole("button", { name: "Log out" });
  await tabTo(page, logOutButton);
  await expect(logOutButton).toHaveCSS("outline-style", "solid");
  await page.keyboard.press("Enter");
  await expect(heading(page, "You are signed out")).toBeVisible();
  expect(await sessionUserId(page)).toBeNull();
});
