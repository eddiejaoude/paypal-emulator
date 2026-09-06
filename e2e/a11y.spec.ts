import { test, expect } from "./support/coverage-fixture";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { createOrder } from "./support/api";
import { SAMPLE_EVENTS } from "@/lib/sample-ids";
import type { Page } from "@playwright/test";

/**
 * The automated accessibility audit (#73 §2.8): axe over every surface Studio
 * ships, failing on serious/critical violations.
 *
 * The routes are DERIVED from the navigation, not listed here — the dashboard
 * rail and the docs nav are the same lists the app renders, so a page added
 * to either is audited without touching this spec. The three that no nav
 * links to (the landing page, the setup wizard, the buyer approval
 * interstitial) are named explicitly, and the two detail routes are reached
 * the way a user reaches them: by following a row.
 *
 * Interactive state gets its own audits. axe sees only what is on screen, so
 * a dialog that is closed is a dialog that was not audited — the webhook
 * payload drawer, the keyboard-shortcut overlay and the ⌘K palette are each
 * opened and audited in place.
 */

/** Every dashboard route, from the rail itself. */
async function dashboardRoutes(page: Page): Promise<string[]> {
  await page.goto("/dashboard");
  const hrefs = await page
    .locator("nav a")
    .evaluateAll((links) =>
      links
        .map((a) => (a as HTMLAnchorElement).getAttribute("href") ?? "")
        .filter((href) => href.startsWith("/dashboard")),
    );
  const unique = [...new Set(hrefs)];
  expect(unique.length).toBeGreaterThan(5);
  return unique;
}

/** Every docs page, from the docs nav itself. */
async function docsRoutes(page: Page): Promise<string[]> {
  await page.goto("/docs");
  const hrefs = await page
    .locator("nav a")
    .evaluateAll((links) =>
      links
        .map((a) => (a as HTMLAnchorElement).getAttribute("href") ?? "")
        .filter((href) => href === "/docs" || href.startsWith("/docs/")),
    );
  const unique = [...new Set(hrefs)];
  expect(unique.length).toBeGreaterThan(5);
  return unique;
}

test.describe("Accessibility", () => {
  test("the landing page and the setup wizard have no serious violations", async ({
    page,
  }) => {
    for (const route of ["/", "/setup"]) {
      await page.goto(route);
      // Both pages carry the structure every other route has: one <main>
      // and one <h1>. The setup wizard used to have neither, which axe
      // reported as moderate (landmark-one-main, page-has-heading-one,
      // region) — asserted here, not merely printed, so it cannot regress
      // silently (#134). The landing page's own heading is level 1 too.
      await expect(page.locator("main")).toBeVisible();
      await expect(
        page.getByRole("heading", { level: 1 }).first(),
      ).toBeVisible();
      // The landing page's architecture diagram mounts client-side, so an
      // audit that ran on arrival would be an audit of the loading
      // placeholder — and the diagram's `role="img"` label and its
      // `aria-describedby` caption reference (#178) are exactly the things
      // axe should be looking at.
      if (route === "/") {
        await expect(page.locator(".react-flow")).toBeVisible();
      }
      await expectNoSeriousA11yViolations(page, route);
    }
  });

  test("every dashboard route has no serious violations", async ({ page }) => {
    for (const route of await dashboardRoutes(page)) {
      await page.goto(route);
      // Audit the settled page: a route audited mid-stream is an audit of a
      // skeleton (#99).
      await expect(page.locator("main")).toBeVisible();
      await expectNoSeriousA11yViolations(page, route);
    }
  });

  test("the payment and customer detail routes have no serious violations", async ({
    page,
  }) => {
    // Both are reached the way a user reaches them — by following a row —
    // which is a SOFT navigation: the new document title arrives with the
    // route's metadata, a moment after the heading paints. Auditing in that
    // gap reports `document-title` (serious) against a page that is simply
    // mid-navigation, so wait for the URL and the title first.
    await page.goto("/dashboard/payments");
    await page.locator('a[href^="/dashboard/payments/"]').first().click();
    await page.waitForURL(/\/dashboard\/payments\/.+/);
    await expect(page.locator("h1").first()).toBeVisible();
    await expect(page).toHaveTitle(/\S/);
    await expectNoSeriousA11yViolations(page, page.url());

    await page.goto("/dashboard/customers");
    await page.locator('a[href^="/dashboard/customers/"]').first().click();
    await page.waitForURL(/\/dashboard\/customers\/.+/);
    await expect(page.locator("h1").first()).toBeVisible();
    await expect(page).toHaveTitle(/\S/);
    await expectNoSeriousA11yViolations(page, page.url());
  });

  test("every docs page has no serious violations", async ({ page }) => {
    for (const route of await docsRoutes(page)) {
      await page.goto(route);
      await expect(page.locator("h1").first()).toBeVisible();
      await expectNoSeriousA11yViolations(page, route);
    }
  });

  test("the buyer approval interstitial has no serious violations", async ({
    page,
    request,
  }) => {
    // The one route with no navigation to it: a buyer arrives from PayPal's
    // approve link, which needs an order to exist.
    const order = await createOrder(request, { amount: "55.00" });
    await page.goto(`/approve?token=${order.id}`);

    await expect(
      page.getByRole("button", { name: /Approve/ }).first(),
    ).toBeVisible();
    await expectNoSeriousA11yViolations(page, "/approve");
  });

  test("the webhook payload drawer has no serious violations while it is open", async ({
    page,
  }) => {
    // The ?event= deep link, not a row click: it opens the same drawer on a
    // named seeded delivery, so the audit is of one known payload.
    await page.goto(
      `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`,
    );

    const drawer = page.getByRole("dialog", { name: /Webhook event/ });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText(SAMPLE_EVENTS.captureCompleted);
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/webhooks with the payload drawer open",
    );
  });

  test("the keyboard help overlay and the command palette have no serious violations", async ({
    page,
  }) => {
    await page.goto("/dashboard");

    const help = page.getByRole("dialog", { name: /Keyboard shortcuts/ });
    // Retried: a key pressed before hydration is swallowed, exactly as
    // e2e/keyboard.spec.ts handles it.
    await expect(async () => {
      await page.keyboard.press("?");
      await expect(help).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await expectNoSeriousA11yViolations(page, "the keyboard help overlay");

    await page.keyboard.press("Escape");
    await expect(help).not.toBeVisible();

    const palette = page.getByRole("dialog", {
      name: "Search pages, actions, and records",
    });
    // No retry: the header's trigger reports when the ⌘K chord is live, so
    // one press is enough (#135).
    await expect(page.getByRole("button", { name: /Search/ })).toHaveAttribute(
      "data-hydrated",
      "true",
    );
    await page.keyboard.press("ControlOrMeta+k");
    await expect(palette).toBeVisible();
    await expectNoSeriousA11yViolations(page, "the ⌘K command palette");
  });

  test("the sandbox switcher and its add-a-sandbox sheet have no serious violations", async ({
    page,
  }) => {
    // Two more states axe cannot see from a route on its own (#274): the
    // header's profile menu and the sheet the "+" opens.
    //
    // How many profiles this server has is NOT fixed — its data dir is wiped
    // on boot with no profile seeded, so a developer whose `.env.local` still
    // holds the old credential pair gets it adopted as one on the first boot
    // and CI gets none. The menu is therefore addressed by its trigger rather
    // than by a label naming an app, and nothing here counts rows: what is
    // audited is the menu, whatever it happens to list.
    await page.goto("/dashboard");
    // The settled page, heading included: /dashboard streams its content, so
    // an audit that only waited for <main> can still be an audit of the
    // skeleton — and it reports the skeleton's missing <h1> against a page
    // that has one (#99).
    await expect(page.locator("main")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

    const face = page.locator(
      '[data-testid="sandbox-switcher"] button[aria-haspopup="menu"]',
    );
    const menu = page.getByRole("menu", { name: "Sandbox profiles" });
    // Retried: a click before hydration is swallowed, as elsewhere in this
    // suite.
    await expect(async () => {
      await face.click();
      await expect(menu).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    await expectNoSeriousA11yViolations(page, "the sandbox switcher menu");

    await menu.getByRole("menuitem", { name: "Add sandbox" }).click();
    const sheet = page.getByRole("dialog", { name: "Add a sandbox" });
    await expect(sheet).toBeVisible();
    await expectNoSeriousA11yViolations(page, "the add-a-sandbox sheet");
  });
});
