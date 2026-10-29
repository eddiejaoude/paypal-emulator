import type { Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { holdNavigation } from "./support/hold-navigation";
import { waitForRailHydrated } from "./support/nav-groups";
import { waitForSoftNavigation } from "./support/navigation";
import {
  NAV_GROUPS_COOKIE,
  serializeOpenNavGroups,
  type CollapsibleNavGroup,
} from "@/components/layout/nav-items";

/**
 * The dashboard's answer to a slow navigation (#1200), keeping what #99 and
 * #855 asked of the generic skeleton it replaced: a click on a slow page is
 * acknowledged, and a screen reader hears which page is loading.
 *
 * Every navigation here is held at the server with `holdNavigation`, so the
 * pending state is what the assertions read rather than a race against a
 * fast `next start` render. Each test installs the hold before the
 * `page.goto` that prefetches the rail, for the reason that helper gives.
 * The fast case, where nothing may appear at all, is
 * tests/component/navigation-progress.test.tsx, with fake timers.
 */

const PAYMENTS = "/dashboard/payments";

/** The bar along the top edge of <main>. */
const progressBar = (page: Page) => page.getByTestId("navigation-progress");
/** Its screen-reader status line, mounted whether or not anything is loading. */
const progressLabel = (page: Page) =>
  page.getByTestId("navigation-progress-label");

const paymentsHeading = (page: Page) =>
  page
    .getByRole("main")
    .getByRole("heading", { name: "Payments", level: 1, exact: true });

/** Land on the Overview with `groups` open in the rail, hydrated. */
async function openOverview(
  page: Page,
  baseURL: string | undefined,
  groups: CollapsibleNavGroup[] = [],
): Promise<void> {
  if (!baseURL) throw new Error("playwright.config.ts sets a baseURL");
  await page.context().addCookies([
    {
      name: NAV_GROUPS_COOKIE,
      value: serializeOpenNavGroups(new Set(groups)),
      url: baseURL,
    },
  ]);
  await page.goto("/dashboard");
  await expect(
    page.getByRole("main").getByRole("heading", { name: "Overview" }),
  ).toBeVisible();
  await waitForRailHydrated(page);
}

/** What a held navigation to Payments must show, from any entry point. */
async function expectPaymentsAnnounced(page: Page): Promise<void> {
  await expect(progressBar(page)).toBeVisible();
  await expect(progressLabel(page)).toHaveRole("status");
  // No `aria-busy`: Chromium fires no live-region event for a change inside
  // a busy live root, so the label would go unspoken (#855).
  await expect(progressLabel(page)).not.toHaveAttribute("aria-busy");
  await expect(progressLabel(page)).toHaveText("Loading Payments");
}

/** Once the held page is let through: the page, and nothing left behind. */
async function expectPaymentsLanded(page: Page): Promise<void> {
  await waitForSoftNavigation(page, (url) => url.pathname === PAYMENTS);
  await expect(paymentsHeading(page)).toBeVisible();
  await expect(progressBar(page)).toBeHidden();
  await expect(progressLabel(page)).toHaveText("");
}

test.describe("Slow navigation feedback", () => {
  test("a held rail navigation shows the bar and names the page", async ({
    page,
    baseURL,
  }) => {
    const navigation = await holdNavigation(page, PAYMENTS);
    try {
      await openOverview(page, baseURL, ["Resources"]);
      // Nothing is in flight, so the status line is there and silent.
      await expect(progressLabel(page)).toHaveText("");
      await expect(progressBar(page)).toHaveCount(0);

      await page
        .locator("aside")
        .getByRole("link", { name: "Payments", exact: true })
        .click();

      await expectPaymentsAnnounced(page);
      // The sweep runs when motion is allowed; reduced motion stills it
      // (the test below).
      await expect(progressBar(page)).toHaveCSS(
        "animation-name",
        "navigation-progress-sweep",
      );
      // The page being left is still the one on screen: no fallback
      // replaced it.
      await expect(
        page.getByRole("main").getByRole("heading", { name: "Overview" }),
      ).toBeVisible();
      await expectNoSeriousA11yViolations(page, "a held rail navigation");
    } finally {
      navigation.release();
    }
    await expectPaymentsLanded(page);
  });

  test("a rail link followed from the keyboard gives the same feedback and keeps focus", async ({
    page,
    baseURL,
  }) => {
    const navigation = await holdNavigation(page, PAYMENTS);
    try {
      await openOverview(page, baseURL, ["Resources"]);
      const link = page
        .locator("aside")
        .getByRole("link", { name: "Payments", exact: true });
      await link.focus();
      await page.keyboard.press("Enter");

      await expectPaymentsAnnounced(page);
      // The indicator is aria-hidden and the status line is not focusable:
      // neither takes focus from the link that was followed.
      await expect(link).toBeFocused();
    } finally {
      navigation.release();
    }
    await expectPaymentsLanded(page);
  });

  test("a held navigation from the command palette names the page", async ({
    page,
    baseURL,
  }) => {
    const navigation = await holdNavigation(page, PAYMENTS);
    try {
      await openOverview(page, baseURL);
      await page.keyboard.press("Meta+k");
      await page
        .getByRole("combobox", { name: /Search pages/ })
        .fill("payments");
      await expect(page.getByRole("option").first()).toContainText("Payments");
      await page.keyboard.press("Enter");

      // The palette has closed by now, and the feedback outlives it.
      await expect(
        page.getByRole("dialog", {
          name: "Search pages, actions, and records",
        }),
      ).toHaveCount(0);
      await expectPaymentsAnnounced(page);
      await expectNoSeriousA11yViolations(page, "a held palette navigation");
    } finally {
      navigation.release();
    }
    await expectPaymentsLanded(page);
  });

  test("a held navigation from the g shortcut names the page", async ({
    page,
    baseURL,
  }) => {
    const navigation = await holdNavigation(page, PAYMENTS);
    try {
      await openOverview(page, baseURL);
      await page.keyboard.press("g");
      await page.keyboard.press("p");

      await expectPaymentsAnnounced(page);
      await expectNoSeriousA11yViolations(page, "a held shortcut navigation");
    } finally {
      navigation.release();
    }
    await expectPaymentsLanded(page);
  });

  test("a held detail page from the palette reads Loading this page", async ({
    page,
    baseURL,
    request,
  }) => {
    // A record from the palette's own index, as e2e/search.spec.ts takes
    // one, so no sample id is hardcoded here. An order, whose detail route
    // the rail does not list.
    const index = (await (
      await request.get("/api/paypal-emulator/search")
    ).json()) as Array<{
      type: string;
      id: string;
      label: string;
      href: string;
    }>;
    const order = index.find(
      (r) => r.type === "order" && r.href.startsWith(`${PAYMENTS}/`),
    );
    if (!order) throw new Error("the sample data has no order to open");
    const detail = new URL(order.href, "http://localhost").pathname;

    const navigation = await holdNavigation(page, detail);
    try {
      await openOverview(page, baseURL);
      await page.keyboard.press("Meta+k");
      await page.getByRole("combobox", { name: /Search pages/ }).fill(order.id);
      await expect(page.getByRole("option").first()).toContainText(order.label);
      await page.keyboard.press("Enter");

      await expect(progressBar(page)).toBeVisible();
      await expect(progressLabel(page)).toHaveText("Loading this page");
    } finally {
      navigation.release();
    }
    await waitForSoftNavigation(page, (url) => url.pathname === detail);
    await expect(progressBar(page)).toBeHidden();
    await expect(progressLabel(page)).toHaveText("");
  });

  test("under reduced motion the bar is still and still shown", async ({
    page,
    baseURL,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const navigation = await holdNavigation(page, PAYMENTS);
    try {
      await openOverview(page, baseURL, ["Resources"]);
      await page
        .locator("aside")
        .getByRole("link", { name: "Payments", exact: true })
        .click();

      await expect(progressBar(page)).toBeVisible();
      await expect(progressBar(page)).toHaveCSS("animation-name", "none");
      await expect(progressLabel(page)).toHaveText("Loading Payments");
    } finally {
      navigation.release();
    }
    await expectPaymentsLanded(page);
  });
});
