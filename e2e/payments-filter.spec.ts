import type { Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { waitForSoftNavigation } from "./support/navigation";
import { SAMPLE_ORDERS } from "@/lib/sample-ids";
import type { TransactionSearchFilters } from "@/lib/transaction-filters";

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
    await waitForSoftNavigation(
      page,
      new RegExp(`q=${SAMPLE_ORDERS.chenCaptured}`),
    );

    await expect(
      page.getByRole("link", { name: SAMPLE_ORDERS.chenCaptured, exact: true }),
    ).toBeVisible();
    await expect(page.getByText("1 matching payments")).toBeVisible();

    // Clear restores the unfiltered list
    await page.getByRole("button", { name: "Clear" }).click();
    await waitForSoftNavigation(page, /\/dashboard\/payments$/);
    await expect(page.getByText(/\d+ payments/)).toBeVisible();
  });

  test("the Back button restores the filter inputs, not just the rows", async ({
    page,
  }) => {
    await page.goto("/dashboard/payments");

    await page.getByLabel("Search").fill(SAMPLE_ORDERS.chenCaptured);
    await page.getByRole("button", { name: "Apply" }).click();
    await waitForSoftNavigation(
      page,
      new RegExp(`q=${SAMPLE_ORDERS.chenCaptured}`),
    );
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
    const nextLink = nav.getByRole("link", { name: "Next", exact: true });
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

  test.describe("Transaction Search filters", () => {
    // Whatever a test stored is put back here, pass or fail. In afterEach,
    // not at the end of the body or in a `finally`: a timeout abandons the
    // body mid-await. Without it one failed attempt left its filters saved,
    // and every retry then failed at "they start unset" whatever the first
    // failure had been (#945).
    test.afterEach(async ({ page }) => {
      await page.goto("/dashboard/payments");
      const filters = page.getByTestId("sync-filters");
      // Server rendered from the store, before any select is touched: when
      // it already reads unset there is nothing to put back.
      if (await filters.getByText("no PayPal-side filters").isVisible()) {
        return;
      }
      await formHydrated(page);
      await filters.getByLabel("Transaction status").selectOption("");
      await filters.getByLabel("Transaction type").selectOption("");
      await filters.getByLabel("Currency").selectOption("");
      await saveSyncFilters(page, { status: "", type: "", currency: "" });
      // A refused reset still answers 200 (`success: false`), so prove it
      // the way the next test reads it: from the store, after a reload.
      await page.reload();
      await expect(
        page.getByTestId("sync-filters").getByText("no PayPal-side filters"),
      ).toBeVisible();
    });

    test("are saved for the next sync", async ({ page }) => {
      await page.goto("/dashboard/payments");
      const filters = page.getByTestId("sync-filters");

      // They start unset, and the line under them says exactly that — a
      // control that claimed to be filtering when it was not would be worse
      // than none.
      await expect(filters.getByText("no PayPal-side filters")).toBeVisible();

      await formHydrated(page);
      await filters.getByLabel("Transaction status").selectOption("S");
      await filters.getByLabel("Transaction type").selectOption("T0006");
      await saveSyncFilters(page, { status: "S", type: "T0006", currency: "" });

      // Persisted as settings, not in the URL: a reload keeps them, and the
      // address bar never carried them.
      await page.reload();
      expect(page.url()).not.toContain("transaction_status");
      await expect(
        page.getByTestId("sync-filters").getByText("status S · type T0006"),
      ).toBeVisible();
    });
  });
});

/**
 * Wait until the form's clicks and selects reach React. Picked before
 * hydration, a select changes the DOM but not React's state, and the save then
 * sends the old filters. `data-hydrated` on the header's search trigger is
 * the app shell's report that hydration has flushed, the same gate
 * e2e/cassette.spec.ts and e2e/payment-actions.spec.ts use.
 */
async function formHydrated(page: Page): Promise<void> {
  await expect(page.getByRole("button", { name: /Search/ })).toHaveAttribute(
    "data-hydrated",
    "true",
  );
}

/**
 * Click "Save sync filters" and wait for updateTransactionFilters to answer.
 *
 * The line under the selects cannot tell a saved filter from an unsaved one:
 * before the first save it reads the selects
 * (components/dashboard/payments-filter.tsx, `saved ?? { status, type,
 * currency }`, #957), so it already shows the new filters before the click.
 * Waiting on it let a reload race the Server Action, and on a loaded machine
 * the reload rendered first and showed the filters from before the save
 * (#945). The action's own answer is the proof: Next sends it only after the
 * action has run. Matched the way `modeAnswered` in e2e/cassette.spec.ts
 * matches its action, by `next-action` on this page's path and by the
 * filters it carries, so no other action on the page can satisfy it.
 *
 * The argument is rebuilt in the order the component passes it
 * (`updateTransactionFilters({ status, type, currency })` in
 * payments-filter.tsx), because the match is on its JSON text and a caller's
 * literal in another key order would never match.
 */
async function saveSyncFilters(
  page: Page,
  filters: Record<keyof TransactionSearchFilters, string>,
): Promise<void> {
  const argument = JSON.stringify({
    status: filters.status,
    type: filters.type,
    currency: filters.currency,
  });
  const answered = page.waitForResponse(
    (response) => {
      const request = response.request();
      return (
        new URL(response.url()).pathname === "/dashboard/payments" &&
        request.method() === "POST" &&
        request.headers()["next-action"] !== undefined &&
        (request.postData() ?? "").includes(argument)
      );
    },
    { timeout: 15_000 },
  );
  await page
    .getByTestId("sync-filters")
    .getByRole("button", { name: "Save sync filters" })
    .click();
  const response = await answered.catch((error: unknown) => {
    throw new Error(
      `updateTransactionFilters(${argument}) was not answered within 15s: no next-action POST on /dashboard/payments carried those filters`,
      { cause: error },
    );
  });
  expect(
    response.status(),
    `updateTransactionFilters(${argument}) did not answer 200`,
  ).toBe(200);
}
