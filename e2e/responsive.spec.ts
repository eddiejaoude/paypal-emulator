import { test, expect } from "./support/coverage-fixture";
import { createOrder } from "./support/api";
import {
  DEFAULT_SETTINGS_TAB,
  SETTINGS_TABS,
  settingsUrl,
} from "./support/settings";
import { unfoldNavGroup } from "./support/nav-groups";
import { waitForSoftNavigation } from "./support/navigation";
import { SAMPLE_EVENTS } from "@/lib/sample-ids";
import {
  collapsibleNavGroups,
  navGroups,
  navItems,
} from "@/components/layout/nav-items";
import type { Locator, Page } from "@playwright/test";

/**
 * The dashboard on narrow viewports (#3), plus the public landing page — the
 * one route no navigation links to, and the one carrying the widest
 * fixed-width content in the app (#178).
 *
 * Two widths, both real devices: a phone (390×844, iPhone 14) where the 14rem
 * sidebar is replaced by a drawer, and a small tablet (768×1024) where the
 * permanent rail is back and the header has to fit beside it. The point of
 * every assertion here is that nothing needs WHOLE-PAGE horizontal scrolling
 * and every control is still reachable — wide tables scroll inside their own
 * wrapper instead.
 */

const PHONE = { width: 390, height: 844 };
const TABLET = { width: 768, height: 1024 };

/** Apple's and Android's minimum comfortable touch target. */
const TOUCH_MIN = 44;

const trigger = (page: Page): Locator =>
  page.getByRole("button", { name: "Open navigation menu" });

const drawer = (page: Page): Locator =>
  page.getByRole("dialog", { name: "Navigation" });

/**
 * Every dashboard route, taken from the navigation itself rather than a list
 * duplicated here — a page added to the rail is covered without touching this
 * spec.
 */
async function navRoutes(nav: Locator): Promise<string[]> {
  const hrefs = await nav
    .locator("nav a")
    .evaluateAll((links) =>
      links
        .map((a) => (a as HTMLAnchorElement).getAttribute("href") ?? "")
        .filter((href) => href.startsWith("/dashboard")),
    );
  expect(hrefs.length).toBeGreaterThan(5);
  return hrefs;
}

/**
 * The whole document must never scroll sideways. `scrollWidth` on the root
 * element is the check the issue asks for: it counts anything that widened the
 * page, wherever it came from.
 */
async function expectNoDocumentOverflow(page: Page): Promise<void> {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    scrollWidth,
    `${new URL(page.url()).pathname} scrolls the document sideways at ${innerWidth}px`,
  ).toBeLessThanOrEqual(innerWidth);
}

async function expectTouchTarget(target: Locator, name: string): Promise<void> {
  const box = await target.boundingBox();
  expect(box, `${name} has no box`).not.toBeNull();
  expect(box!.width, `${name} width`).toBeGreaterThanOrEqual(TOUCH_MIN);
  expect(box!.height, `${name} height`).toBeGreaterThanOrEqual(TOUCH_MIN);
}

/** The focusables the drawer's own Tab trap considers, in DOM order. */
const FOCUSABLES =
  'button, a[href], input, select, [tabindex]:not([tabindex="-1"])';

test.describe("Dashboard on a phone", () => {
  test.use({ viewport: PHONE });

  test("the permanent rail is replaced by a labelled menu button, and the skip link is still first", async ({
    page,
  }) => {
    await page.goto("/dashboard");

    // The rail itself is still in the DOM (same markup as desktop) but hidden.
    await expect(page.locator("aside").first()).toBeHidden();
    await expect(trigger(page)).toBeVisible();
    await expect(trigger(page)).toHaveAttribute("aria-expanded", "false");
    await expectTouchTarget(trigger(page), "menu button");

    // #71's skip link must remain the first tab stop, ahead of the trigger.
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("link", { name: "Skip to main content" }),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(trigger(page)).toBeFocused();
  });

  test("the drawer opens with focus inside, traps Tab, and Escape returns focus to the trigger", async ({
    page,
  }) => {
    await page.goto("/dashboard");

    // Retry the open: a click landing before hydration does nothing.
    await expect(async () => {
      await trigger(page).click();
      await expect(drawer(page)).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });

    await expect(drawer(page)).toHaveAttribute("aria-modal", "true");
    await expect(trigger(page)).toHaveAttribute("aria-expanded", "true");

    const close = drawer(page).getByRole("button", {
      name: "Close navigation menu",
    });
    await expect(close).toBeFocused();
    await expectTouchTarget(close, "drawer close button");

    // The page underneath must not scroll while the drawer covers it.
    await expect
      .poll(() => page.evaluate(() => document.body.style.overflow))
      .toBe("hidden");

    // Tab from the last focusable inside the panel cycles back to the first.
    await drawer(page).evaluate((panel, selector) => {
      const focusables = panel.querySelectorAll<HTMLElement>(selector);
      // Runs in the page, so no helper import is available here.
      focusables[focusables.length - 1]?.focus();
    }, FOCUSABLES);
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();

    // …and Shift+Tab off the first wraps to the last.
    const lastLabel = await drawer(page).evaluate((panel, selector) => {
      const focusables = panel.querySelectorAll<HTMLElement>(selector);
      return focusables[focusables.length - 1]?.textContent?.trim() ?? "";
    }, FOCUSABLES);
    await close.focus();
    await page.keyboard.press("Shift+Tab");
    expect(
      await page.evaluate(() => document.activeElement?.textContent?.trim()),
    ).toBe(lastLabel);

    await page.keyboard.press("Escape");
    await expect(drawer(page)).toHaveCount(0);
    await expect(trigger(page)).toBeFocused();
    await expect(trigger(page)).toHaveAttribute("aria-expanded", "false");
    // Scroll lock released with it.
    await expect
      .poll(() => page.evaluate(() => document.body.style.overflow))
      .toBe("");
  });

  test("a click outside the drawer closes it, and following a link inside navigates and closes it", async ({
    page,
  }) => {
    await page.goto("/dashboard");

    await expect(async () => {
      await trigger(page).click();
      await expect(drawer(page)).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });

    // The panel is 18rem wide; this lands on the backdrop beside it.
    await page.mouse.click(PHONE.width - 20, 400);
    await expect(drawer(page)).toHaveCount(0);

    await trigger(page).click();
    await expect(drawer(page)).toBeVisible();
    // The nav row, not the feed heading's link to the same page.
    await drawer(page)
      .locator("nav")
      .getByRole("link", { name: /^Activity/ })
      .click();
    await waitForSoftNavigation(page, /\/dashboard\/activity/);
    await expect(drawer(page)).toHaveCount(0);
  });

  test("every drawer navigation row and section heading is a 44px touch target, under the same three group labels as the rail", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await expect(async () => {
      await trigger(page).click();
      await expect(drawer(page)).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });

    // The headings that fold Resources and Observe (#1021) are touch
    // targets themselves, and opening them puts every row on screen.
    for (const group of collapsibleNavGroups) {
      await expectTouchTarget(
        drawer(page).getByRole("button", { name: new RegExp(`^${group}`) }),
        `drawer heading ${group}`,
      );
      await unfoldNavGroup(drawer(page), group);
    }

    const links = drawer(page).locator("nav a");
    const count = await links.count();
    expect(count).toBeGreaterThan(5);
    for (let i = 0; i < count; i++) {
      const link = links.nth(i);
      await expectTouchTarget(link, `drawer link ${await link.innerText()}`);
    }

    // The drawer renders the same Sidebar panel, so #445's grouping arrives
    // here for free, while the denser desktop rows do not follow it.
    for (const group of navGroups) {
      await expect(
        drawer(page).getByText(group, { exact: true }),
      ).toBeVisible();
      await expect(
        drawer(page)
          .getByRole("list", { name: group })
          .getByRole("link")
          .first(),
      ).toBeVisible();
    }
  });

  test("no public or dashboard route scrolls the document sideways", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await expect(async () => {
      await trigger(page).click();
      await expect(drawer(page)).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    const routes = await navRoutes(drawer(page));
    await page.keyboard.press("Escape");

    // The landing page carries the widest fixed-width content PayPal Emulator has —
    // 236px diagram cards inside a fixed-height canvas, and a <pre> of shell
    // commands — and no nav links to it, so it is named here (#178).
    for (const route of ["/", ...routes]) {
      await page.goto(route);
      await expect(page.locator("main")).toBeVisible();
      // On `/` the widest element arrives with hydration: the ReactFlow
      // canvas mounts client-side, so a check that ran before it would be a
      // check of the placeholder.
      if (route === "/") {
        await expect(page.locator(".react-flow")).toBeVisible();
      }
      await expectNoDocumentOverflow(page);
    }
  });

  test("the complex pages fit inside <main> — nothing is behind a sideways scroll", async ({
    page,
  }) => {
    // Stricter than the document check above: <main> is itself a scroll
    // container, so a page can stay inside the document and still hide its
    // right-hand half. These carry the wide tables, the request inspector,
    // the catalog editor and the cURL snippet — the surfaces that used to.
    for (const route of [
      "/dashboard/payments",
      "/dashboard/requests",
      "/dashboard/catalog",
      // The bare URL, which is the default Sandbox tab — and the tab that
      // carries the widest thing on the page, the cURL snippet. The other
      // three tabs get their own row below.
      "/dashboard/settings",
      ...SETTINGS_TABS.filter((t) => t.id !== DEFAULT_SETTINGS_TAB).map((t) =>
        settingsUrl(t.id),
      ),
    ]) {
      await page.goto(route);
      await expect(page.locator("main")).toBeVisible();
      const overflow = await page
        .locator("main")
        .evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(overflow, `${route} scrolls sideways inside <main>`).toBe(0);
    }
  });

  test("the payments table scrolls inside its own wrapper, id column first", async ({
    page,
  }) => {
    await page.goto("/dashboard/payments");
    const table = page.locator("table").first();
    await expect(table).toBeVisible();

    const wrapper = page.locator("div.overflow-x-auto").first();
    const geometry = await wrapper.evaluate((el) => ({
      port: el.clientWidth,
      content: el.scrollWidth,
      overflowX: getComputedStyle(el).overflowX,
      viewport: window.innerWidth,
    }));
    // The wrapper itself fits the screen…
    expect(geometry.port).toBeLessThanOrEqual(geometry.viewport);
    expect(geometry.overflowX).toBe("auto");
    // …while the table is wider than it, so the columns stay readable.
    expect(geometry.content).toBeGreaterThan(geometry.port);

    // The PayPal ID is the first data column, so it is what you see before
    // scrolling anywhere.
    await expect(
      page.getByRole("columnheader", { name: "PayPal ID" }),
    ).toBeVisible();

    // Scrolling it does not move the document.
    await wrapper.evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
    });
    expect(await wrapper.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    await expectNoDocumentOverflow(page);
  });

  test("the webhook payload drawer fits the screen and closes with Escape", async ({
    page,
  }) => {
    await page.goto(
      `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`,
    );
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(SAMPLE_EVENTS.captureCompleted);

    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
    await expectTouchTarget(
      dialog.getByRole("button", { name: "Close event details" }),
      "payload drawer close",
    );
    // The payload JSON is long; it must scroll inside the drawer, not widen it.
    await expectNoDocumentOverflow(page);

    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  });

  test("the approval overlay is usable", async ({ page, request }) => {
    const order = await createOrder(request, { amount: "39.00" });

    await page.goto("/dashboard/payments");
    const dialog = page.getByRole("dialog", {
      name: "Simulated buyer approval",
    });
    await expect(async () => {
      if (!page.url().includes("/dashboard/payments")) {
        await page.goto("/dashboard/payments");
      }
      await page
        .locator("tbody tr")
        .filter({ hasText: order.id })
        .first()
        .getByRole("button", { name: "Approve", exact: true })
        .click();
      await expect(dialog).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });

    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
    await expect(dialog.getByText("$39.00")).toBeVisible();

    const approve = dialog.getByRole("button", { name: "Approve payment" });
    await expect(approve).toBeVisible();
    await expectTouchTarget(approve, "approve button");
    // The overlay's own close affordance is reachable, not off-screen.
    await expectTouchTarget(
      page.getByRole("button", { name: "Close" }),
      "overlay close",
    );
    await expectNoDocumentOverflow(page);

    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(/\/dashboard\/payments/);
  });
});

test.describe("Dashboard on a small tablet", () => {
  test.use({ viewport: TABLET });

  test("the permanent rail is back and the drawer trigger is gone", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await expect(page.locator("aside").first()).toBeVisible();
    await expect(trigger(page)).toBeHidden();
  });

  test("every header control stays inside the viewport", async ({ page }) => {
    await page.goto("/dashboard");
    const header = page.locator("header").first();
    await expect(header).toBeVisible();

    const escapes = await header.evaluate((el) =>
      [...el.querySelectorAll("a, button, div[title]")]
        .map((c) => ({
          label: (c.textContent ?? "").trim().slice(0, 24),
          right: c.getBoundingClientRect().right,
        }))
        .filter((c) => c.right > window.innerWidth + 1),
    );
    expect(escapes).toEqual([]);
  });

  // One test per route (#1059). A single walk over every page shared one
  // 30s budget and timed out on a loaded machine without saying which page
  // was slow. The routes come from nav-items.ts, the list the rail renders,
  // because tests are declared before any page exists; the test below holds
  // the rail to that list, so a page added to the rail is still covered
  // without touching this spec. Compared as sets: the order is the rail's
  // business (dashboard.spec.ts), not this coverage check's.
  test("the rail links exactly the pages walked below", async ({ page }) => {
    await page.goto("/dashboard");
    const rail = await navRoutes(page.locator("aside").first());
    expect(rail.toSorted()).toEqual(
      navItems.map((item) => item.href).toSorted(),
    );
  });

  test.describe("no dashboard route scrolls the document sideways", () => {
    for (const { href } of navItems) {
      test(href, async ({ page }) => {
        await page.goto(href);
        await expect(page.locator("main")).toBeVisible();
        await expectNoDocumentOverflow(page);
      });
    }
  });
});
