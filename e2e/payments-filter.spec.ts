import { test, expect } from "./support/coverage-fixture";

/**
 * Orders search + date-range filters: URL-driven, composed with pagination,
 * honest empty states.
 */

test.describe("Payments filters", () => {
  test("search narrows to matching orders and updates the count", async ({
    page,
  }) => {
    await page.goto("/dashboard/payments");

    await page.getByLabel("Search").fill("ORD-8F3K2P");
    await page.getByRole("button", { name: "Apply" }).click();
    await page.waitForURL(/q=ORD-8F3K2P/);

    await expect(
      page.getByRole("link", { name: "ORD-8F3K2P", exact: true }),
    ).toBeVisible();
    await expect(page.getByText("1 matching payments")).toBeVisible();

    // Clear restores the unfiltered list
    await page.getByRole("button", { name: "Clear" }).click();
    await page.waitForURL(/\/dashboard\/payments$/);
    await expect(page.getByText(/\d+ payments/)).toBeVisible();
  });

  test("search matches customer emails too", async ({ page }) => {
    await page.goto("/dashboard/payments?q=sarah.chen");
    await expect(
      page.getByRole("link", { name: "ORD-8F3K2P", exact: true }),
    ).toBeVisible();
    await expect(page.getByText(/matching payments/)).toBeVisible();
  });

  test("an impossible date range shows the filtered empty state", async ({
    page,
  }) => {
    await page.goto("/dashboard/payments?from=2099-01-01");
    await expect(
      page.getByText("No payments match your filters."),
    ).toBeVisible();
    await expect(page.getByText("0 matching payments")).toBeVisible();

    // A wide-open range composed with search finds the seeded order again
    // (search included: the row count exceeds one page in full-suite runs)
    await page.goto(
      "/dashboard/payments?from=2020-01-01&to=2099-12-31&q=ORD-8F3K2P",
    );
    await expect(
      page.getByRole("link", { name: "ORD-8F3K2P", exact: true }),
    ).toBeVisible();
  });

  test("filters survive in pagination links", async ({ page }) => {
    await page.goto("/dashboard/payments?q=ORD");
    // Whether or not a second page exists, the footer nav carries the filter
    const nav = page.getByRole("navigation", { name: /payments pagination/ });
    await expect(nav).toBeVisible();
    const nextLink = nav.getByRole("link", { name: "Next →" });
    if ((await nextLink.count()) > 0) {
      const nextHref = await nextLink.getAttribute("href");
      expect(nextHref).toContain("q=ORD");
      expect(nextHref).toContain("page=2");
    } else {
      // Single page — the Prev/Next controls only render with 2+ pages, so
      // assert the filtered count line instead.
      await expect(nav.getByText(/matching payments/)).toBeVisible();
    }
  });
});
