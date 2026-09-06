import { test, expect } from "./support/coverage-fixture";
import type { Page } from "@playwright/test";

/**
 * The dashboard shell on a real phone — the `mobile` project, which runs
 * Playwright's Pixel 7 descriptor: 412×839 at a 2.625 device pixel ratio,
 * touch input, a mobile user agent and mobile viewport emulation (#73
 * Part 3).
 *
 * e2e/responsive.spec.ts already covers narrow WIDTHS in desktop Chrome
 * (#91), and this spec deliberately does not repeat it. What a resized
 * desktop window cannot show is here: the meta-viewport/visual-viewport
 * behaviour that mobile emulation turns on, and input that is a TAP rather
 * than a mouse click — a control that only responds to `mousedown` is
 * unreachable on a phone, and no `click()` in the suite would notice.
 *
 * #3 (responsive) has landed, so every dashboard route is held to the same
 * rule with no exceptions: the document never scrolls sideways.
 */

const trigger = (page: Page) =>
  page.getByRole("button", { name: "Open navigation menu" });

const drawer = (page: Page) => page.getByRole("dialog", { name: "Navigation" });

/** Open the drawer by touch, retrying until hydration has caught up. */
async function tapOpenDrawer(page: Page): Promise<void> {
  await expect(async () => {
    await trigger(page).tap();
    await expect(drawer(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

/** Every dashboard route, from the drawer's own navigation. */
async function navRoutes(page: Page): Promise<string[]> {
  const hrefs = await drawer(page)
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

test.describe("Dashboard shell on a Pixel 7", () => {
  test("is a touch device with a mobile viewport", async ({ page }) => {
    await page.goto("/dashboard");

    const device = await page.evaluate(() => ({
      touch: "ontouchstart" in window || navigator.maxTouchPoints > 0,
      ratio: window.devicePixelRatio,
      // The meta viewport is what stops a phone rendering the page at 980px
      // and zooming out; without it every assertion below would pass while
      // the text was unreadable.
      viewportMeta: document
        .querySelector('meta[name="viewport"]')
        ?.getAttribute("content"),
      layoutWidth: document.documentElement.clientWidth,
    }));

    expect(device.touch).toBe(true);
    expect(device.ratio).toBeGreaterThan(2);
    expect(device.viewportMeta).toContain("width=device-width");
    // The layout viewport is the device's, not a desktop default.
    expect(device.layoutWidth).toBeLessThan(500);
  });

  test("no dashboard route scrolls the document sideways", async ({ page }) => {
    await page.goto("/dashboard");
    await tapOpenDrawer(page);
    const routes = await navRoutes(page);
    await page.keyboard.press("Escape");

    for (const route of routes) {
      await page.goto(route);
      await expect(page.locator("main")).toBeVisible();
      const { scrollWidth, innerWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(
        scrollWidth,
        `${route} scrolls the document sideways at ${innerWidth}px on a Pixel 7`,
      ).toBeLessThanOrEqual(innerWidth);
    }
  });

  test("the navigation drawer opens, navigates and closes by touch alone", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await tapOpenDrawer(page);

    await expect(trigger(page)).toHaveAttribute("aria-expanded", "true");
    await drawer(page).getByRole("link", { name: "Webhooks" }).tap();
    await expect(page).toHaveURL(/\/dashboard\/webhooks/);
    await expect(drawer(page)).toHaveCount(0);

    // …and a tap on the backdrop beside the panel dismisses it again.
    await tapOpenDrawer(page);
    const width = page.viewportSize()!.width;
    await page.touchscreen.tap(width - 12, 420);
    await expect(drawer(page)).toHaveCount(0);
  });

  test("every wide table pans inside its own wrapper, not the page", async ({
    page,
  }) => {
    // The three table pages, at device metrics: each table is wider than a
    // phone, so the only acceptable answer is a wrapper that scrolls while
    // the page behind it does not.
    for (const route of [
      "/dashboard/payments",
      "/dashboard/requests",
      "/dashboard/webhooks",
    ]) {
      await page.goto(route);
      await expect(page.getByRole("table").first()).toBeVisible();
      const wrapper = page.locator("div.overflow-x-auto").first();

      const geometry = await wrapper.evaluate((el) => ({
        port: el.clientWidth,
        content: el.scrollWidth,
        viewport: window.innerWidth,
      }));
      expect(
        geometry.port,
        `${route} wrapper is wider than the phone`,
      ).toBeLessThanOrEqual(geometry.viewport);

      await wrapper.evaluate((el) => {
        el.scrollLeft = el.scrollWidth;
      });
      const after = await page.evaluate(() => ({
        documentWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(
        after.documentWidth,
        `${route} widened the document when its table was scrolled`,
      ).toBeLessThanOrEqual(after.innerWidth);
    }
  });

  test("the sandbox switcher opens by tap and stays inside the viewport", async ({
    page,
  }) => {
    // The header's profile menu is a 20rem panel anchored to the right of a
    // 412px screen (#274). Two ways that goes wrong on a phone and nowhere
    // else: a control wired to `mousedown` alone is untappable, and a fixed
    // desktop width pushes the panel off the edge — where the shell's
    // overflow-hidden clips it rather than scrolling to it.
    await page.goto("/dashboard");

    // Addressed by the trigger, not by a name that would have to know whether
    // this server ended up with a profile: its data dir is wiped with none
    // seeded, so an old `.env.local` pair on the developer's machine is
    // adopted as one and CI has none.
    const face = page.locator(
      '[data-testid="sandbox-switcher"] button[aria-haspopup="menu"]',
    );
    const menu = page.getByRole("menu", { name: "Sandbox profiles" });
    await expect(async () => {
      await face.tap();
      await expect(menu).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });

    const panel = (await page.getByTestId("sandbox-menu").boundingBox())!;
    const width = page.viewportSize()!.width;
    expect(panel.x).toBeGreaterThanOrEqual(0);
    expect(panel.x + panel.width).toBeLessThanOrEqual(width);

    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth);

    // And the "+" inside it is reachable by touch: it is the last item of the
    // menu whatever the list above it holds.
    await menu.getByRole("menuitem", { name: "Add sandbox" }).tap();
    await expect(
      page.getByRole("dialog", { name: "Add a sandbox" }),
    ).toBeVisible();
  });
});
