import { test, expect } from "./support/coverage-fixture";
import { capturedOrder } from "./support/api";
import { navItems } from "@/components/layout/nav-items";
import type { Page } from "@playwright/test";

/**
 * The Activity page and the rail's unseen badge (#146).
 *
 * Three claims, none of which a unit test can make: the page and the sidebar
 * panel show the SAME feed, the badge counts what Studio ingests and clears
 * when the page is looked at, and no resource page grows an unseen count.
 * Health's persistent pass/warn/fail status (#452) is deliberately not an
 * unseen badge and is excluded from that last claim.
 */

/** The Activity nav row: the only row in the rail with an unseen count. */
const activityRow = (page: Page) =>
  page.locator("aside nav").getByRole("link", { name: /^Activity/ });

/** The feed labels the sidebar panel is showing, top to bottom. */
async function railFeedLabels(page: Page): Promise<string[]> {
  return page
    .locator('aside ul[aria-label="Recent activity"] li')
    .evaluateAll((rows) =>
      // The first <p> of a row is its label; the second is the detail line.
      rows.map((row) => row.querySelector("p")?.textContent?.trim() ?? ""),
    );
}

test.describe("Activity page and the unseen badge", () => {
  test("the page lists what the sidebar lists, in the same order", async ({
    page,
  }) => {
    await page.goto("/dashboard/activity");
    await expect(
      page.getByRole("main").getByRole("heading", { level: 1 }),
    ).toHaveText("Activity");

    const railLabels = await railFeedLabels(page);
    expect(railLabels.length).toBeGreaterThan(0);

    // The same items, from the same builder: the page just asks for more of
    // them, so its first rows ARE the rail's rows.
    const pageLabels = await page
      .locator("tbody tr td:nth-child(2) a")
      .evaluateAll((links) =>
        links.map((link) => link.textContent?.trim() ?? ""),
      );
    expect(pageLabels.slice(0, railLabels.length)).toEqual(railLabels);

    // Every row says what kind of thing it is and how it went, in words —
    // the icon is not a colour-only signal.
    const kinds = await page
      .getByRole("main")
      .getByRole("img")
      .evaluateAll((icons) =>
        icons.map((icon) => icon.getAttribute("aria-label") ?? ""),
      );
    expect(kinds.length).toBe(pageLabels.length);
    for (const name of kinds) {
      expect(name).toMatch(
        /^(payment|webhook|subscriber), (completed|pending|failed|blocked|closed)$/,
      );
    }
  });

  test("the sidebar feed rows carry a type icon with an accessible name", async ({
    page,
  }) => {
    await page.goto("/dashboard");

    const icons = page
      .locator('aside ul[aria-label="Recent activity"]')
      .getByRole("img");
    const names = await icons.evaluateAll((found) =>
      found.map((icon) => icon.getAttribute("aria-label") ?? ""),
    );
    expect(names.length).toBe((await railFeedLabels(page)).length);
    for (const name of names) {
      expect(name).toMatch(/^(payment|webhook|subscriber), \w+$/);
    }
  });

  test("the Overview's activity panel is the same feed, live", async ({
    page,
  }) => {
    await page.goto("/dashboard");

    // Third panel, beside Recent Payments and Webhook Events. It reads the
    // same builder as the rail and the page, so a developer never has to
    // reconcile three answers about what just happened.
    const panel = page.locator(
      '[data-testid="overview-panel"][data-label="Activity"]',
    );
    await expect(panel).toBeVisible();

    const railLabels = await railFeedLabels(page);
    const panelLabels = await panel
      .getByRole("listitem")
      .evaluateAll((rows) =>
        rows.map((row) => row.querySelector("p")?.textContent?.trim() ?? ""),
      );
    expect(panelLabels.length).toBeGreaterThan(0);
    expect(railLabels.slice(0, panelLabels.length)).toEqual(panelLabels);

    // Live, without a reload: the panel is server rendered, so it moves on
    // the same SSE nudge the rail's feed does rather than on a poll of its
    // own. An order captured through the emulator is the cheapest real
    // event that proves it. The assertion is that the item ARRIVES, not
    // that it leads: a capture also delivers a webhook, and which of the
    // two the merge puts first is the feed's business, not this test's.
    const orderId = await capturedOrder(page.request, { amount: "31.00" });
    await expect(
      panel.getByRole("listitem").filter({ hasText: orderId }),
    ).toHaveCount(1, { timeout: 15_000 });
  });

  test("the badge counts new items, clears on the visit, and stays clear while the page is open", async ({
    page,
    request,
  }) => {
    // Start from "seen": whatever earlier specs left in the feed is history.
    await page.goto("/dashboard/activity");
    await expect(activityRow(page)).toHaveText("Activity");

    // A Test Lab order, fired from somewhere else — a payment row and the
    // webhook deliveries its capture emits, all ingested now.
    await page.goto("/dashboard/payments");
    await capturedOrder(request);

    await page.goto("/dashboard/payments");
    await expect(activityRow(page)).toHaveText(/^Activity\d+ unseen$/);

    // Opening the page clears it — without a navigation: the page marks the
    // feed seen and the rail re-reads the count it already listens for.
    await page.goto("/dashboard/activity");
    await expect(activityRow(page)).toHaveText("Activity");

    // …and a further order lands in the feed WITHOUT badging it, because the
    // developer is looking at the rows as they arrive.
    const second = await capturedOrder(request);
    await expect(page.getByRole("main")).toContainText(second.slice(0, 8), {
      timeout: 15_000,
    });
    await expect(activityRow(page)).toHaveText("Activity");
  });

  test("no other nav row grows an unseen count", async ({ page }) => {
    // Fresh activity in the feed, so this runs in the state where its unseen
    // badge exists. Health may also contain a number, but its label names a
    // pass/warn/fail verdict rather than pretending a third feed arrived.
    await page.goto("/dashboard");

    const rows = await page
      .locator("aside nav")
      .getByRole("link")
      .evaluateAll((links) =>
        links.map((link) => link.textContent?.trim() ?? ""),
      );
    // The rail renders every page in the shared list (#155 derives the same
    // way): a row missing here would make the rest of this vacuous.
    expect(rows.length).toBe(navItems.length);

    for (const row of rows) {
      if (row.startsWith("Activity") || row.startsWith("Health")) continue;
      expect(row, `${row} must not carry a count`).not.toMatch(/\d/);
    }
    // Health's own chip, by the text a reader sees: a verdict or one of the
    // two stateless answers. Located by text rather than by how the chip
    // hides its label from the accessibility tree.
    await expect(
      page
        .locator("aside nav")
        .getByRole("link", { name: /^Health/ })
        .getByText(/^(?:Checking|Unknown|\d+ (?:pass|warn|fail))$/),
    ).toBeVisible();
  });

  test("the page pages, and its rows link out to the record", async ({
    page,
  }) => {
    await page.goto("/dashboard/activity");

    // The pager names the total it is paging through, whether or not there
    // is a second page to go to.
    await expect(
      page.getByRole("navigation", { name: "items pagination" }),
    ).toBeVisible();

    // The first row's link is the real, middle-clickable way out.
    const firstLink = page.locator("tbody tr td:nth-child(2) a").first();
    const href = await firstLink.getAttribute("href");
    expect(href).toMatch(/^\/dashboard\/(payments|webhooks|subscriptions)$/);
    await firstLink.click();
    await expect(page).toHaveURL(new RegExp(`${href}$`));
  });
});
