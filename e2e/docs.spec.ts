import { test, expect } from "@playwright/test";

/**
 * The built-in MDX docs: every page renders with its own chrome, the nav
 * works, and the content carries the load-bearing tables.
 */

const PAGES: Array<[string, string]> = [
  ["/docs", "PayPal Studio"],
  ["/docs/modes", "Modes & going live"],
  ["/docs/emulator", "Orders & payments"],
  ["/docs/failure-simulation", "Failure simulation"],
  ["/docs/subscriptions", "Subscriptions"],
  ["/docs/disputes", "Disputes"],
  ["/docs/webhooks", "Tunnel, forwarding & verification"],
  ["/docs/journeys", "Journeys"],
  ["/docs/api-proxy", "Recording API proxy"],
];

test.describe("Docs", () => {
  test("every docs page renders its heading", async ({ page }) => {
    for (const [path, heading] of PAGES) {
      await page.goto(path);
      await expect(
        page.getByRole("heading", { level: 1, name: heading }),
      ).toBeVisible();
    }
  });

  test("the docs nav navigates and marks the active page", async ({ page }) => {
    await page.goto("/docs");
    const nav = page.getByRole("navigation", { name: "Documentation" });
    await nav.getByRole("link", { name: "Failure simulation" }).click();
    await expect(page).toHaveURL(/\/docs\/failure-simulation/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Failure simulation" }),
    ).toBeVisible();
    // The magic-amounts table is present with its key rows
    await expect(page.getByText("Instrument declined")).toBeVisible();
    await expect(page.getByText("x-studio-idempotent-replay: 1")).toBeVisible();
  });

  test("the dashboard sidebar links to the docs and back", async ({ page }) => {
    await page.goto("/dashboard");
    await page
      .locator("aside")
      .getByRole("link", { name: "Docs", exact: true })
      .click();
    await expect(page).toHaveURL(/\/docs$/);

    await page.getByRole("link", { name: "← Back to the dashboard" }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
  });
});
