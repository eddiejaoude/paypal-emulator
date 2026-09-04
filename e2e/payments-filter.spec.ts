import { test, expect } from "./support/coverage-fixture";
import { SAMPLE_ORDERS } from "@/lib/sample-ids";

/**
 * Orders search + date-range filters: URL-driven, composed with pagination,
 * honest empty states — and the three Transaction Search filters the next
 * sync sends to PayPal (#49), which are settings rather than URL state.
 *
 * @action updateTransactionFilters
 */

test.describe("Payments filters", () => {
  test("search narrows to matching orders and updates the count", async ({
    page,
  }) => {
    await page.goto("/dashboard/payments");

    await page.getByLabel("Search").fill(SAMPLE_ORDERS.chenCaptured);
    await page.getByRole("button", { name: "Apply" }).click();
    await page.waitForURL(new RegExp(`q=${SAMPLE_ORDERS.chenCaptured}`));

    await expect(
      page.getByRole("link", { name: SAMPLE_ORDERS.chenCaptured, exact: true }),
    ).toBeVisible();
    await expect(page.getByText("1 matching payments")).toBeVisible();

    // Clear restores the unfiltered list
    await page.getByRole("button", { name: "Clear" }).click();
    await page.waitForURL(/\/dashboard\/payments$/);
    await expect(page.getByText(/\d+ payments/)).toBeVisible();
  });

  test("the Back button restores the filter inputs, not just the rows", async ({
    page,
  }) => {
    await page.goto("/dashboard/payments");

    await page.getByLabel("Search").fill(SAMPLE_ORDERS.chenCaptured);
    await page.getByRole("button", { name: "Apply" }).click();
    await page.waitForURL(new RegExp(`q=${SAMPLE_ORDERS.chenCaptured}`));
    await expect(page.getByLabel("Search")).toHaveValue(
      SAMPLE_ORDERS.chenCaptured,
    );

    // Back drops `?q=` without remounting the filter, so the inputs only
    // learn about it through their props. They used to keep showing the old
    // query while the table below listed every payment (#187).
    await page.goBack();
    await page.waitForURL(/\/dashboard\/payments$/);
    await expect(page.getByText(/\d+ payments/)).toBeVisible();
    await expect(page.getByLabel("Search")).toHaveValue("");
  });

  test("search matches customer emails too", async ({ page }) => {
    await page.goto("/dashboard/payments?q=sarah.chen");
    await expect(
      page.getByRole("link", { name: SAMPLE_ORDERS.chenCaptured, exact: true }),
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
      `/dashboard/payments?from=2020-01-01&to=2099-12-31&q=${SAMPLE_ORDERS.chenCaptured}`,
    );
    await expect(
      page.getByRole("link", { name: SAMPLE_ORDERS.chenCaptured, exact: true }),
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

  test("the Transaction Search filters are saved for the next sync", async ({
    page,
  }) => {
    await page.goto("/dashboard/payments");
    const filters = page.getByTestId("sync-filters");

    // They start unset, and the line under them says exactly that — a control
    // that claimed to be filtering when it was not would be worse than none.
    await expect(filters.getByText("no PayPal-side filters")).toBeVisible();

    await filters.getByLabel("Transaction status").selectOption("S");
    await filters.getByLabel("Transaction type").selectOption("T0006");
    await filters.getByRole("button", { name: "Save sync filters" }).click();

    await expect(filters.getByText("status S · type T0006")).toBeVisible({
      timeout: 15_000,
    });

    // Persisted as settings, not in the URL: a reload keeps them, and the
    // address bar never carried them.
    await page.reload();
    expect(page.url()).not.toContain("transaction_status");
    await expect(
      page.getByTestId("sync-filters").getByText("status S · type T0006"),
    ).toBeVisible();

    // Reset, so the sandbox project's sync assertions are not narrowed by a
    // filter this spec left behind (different server, same habit).
    await page
      .getByTestId("sync-filters")
      .getByLabel("Transaction status")
      .selectOption("");
    await page
      .getByTestId("sync-filters")
      .getByLabel("Transaction type")
      .selectOption("");
    await page
      .getByTestId("sync-filters")
      .getByRole("button", { name: "Save sync filters" })
      .click();
    await expect(
      page.getByTestId("sync-filters").getByText("no PayPal-side filters"),
    ).toBeVisible({ timeout: 15_000 });
  });
});
