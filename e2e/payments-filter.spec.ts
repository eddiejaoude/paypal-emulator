import { test, expect } from "./support/coverage-fixture";
import { waitForSoftNavigation } from "./support/navigation";
import { SAMPLE_EMAILS, SAMPLE_ORDERS } from "@/lib/sample-ids";

/**
 * Orders search + date-range filters and the status / type / currency chips:
 * URL-driven, composed with pagination, honest empty states. Offline there
 * is no PayPal sync, so the Transaction Search sync scope (#49) is absent;
 * its save and reload are held in tests/component/payments-filter.test.tsx
 * and, against PayPal's sandbox, in e2e/sandbox-mode.spec.ts (#1193).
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

  test("a status chip narrows the rows in place, and Back restores them", async ({
    page,
  }) => {
    // Scoped to one buyer, so both rows sit on page 1 however many orders
    // the rest of the suite has created.
    await page.goto(`/dashboard/payments?q=${SAMPLE_EMAILS.chen}`);
    const status = page.getByRole("list", { name: "Status", exact: true });
    const captured = page.getByRole("link", {
      name: SAMPLE_ORDERS.chenCaptured,
      exact: true,
    });
    const declined = page.getByRole("link", {
      name: SAMPLE_ORDERS.chenDeclined,
      exact: true,
    });
    await expect(captured).toBeVisible();
    await expect(declined).toBeVisible();
    await expect(
      status.getByRole("link", { name: "Any", exact: true }),
    ).toHaveAttribute("aria-current", "page");

    await status.getByRole("link", { name: "DECLINED", exact: true }).click();
    await waitForSoftNavigation(page, /status=DECLINED/);
    // The chip changed its own parameter and kept the search.
    expect(new URL(page.url()).searchParams.get("q")).toBe(SAMPLE_EMAILS.chen);
    await expect(declined).toBeVisible();
    await expect(captured).toHaveCount(0);
    await expect(page.getByText(/\d+ matching payments/)).toBeVisible();
    await expect(
      status.getByRole("link", { name: "DECLINED", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    // The search box still holds the query the chip kept.
    await expect(page.getByLabel("Search")).toHaveValue(SAMPLE_EMAILS.chen);

    await page.goBack();
    await page.waitForURL((url) => !url.searchParams.has("status"));
    await expect(captured).toBeVisible();
    await expect(declined).toBeVisible();
    await expect(
      status.getByRole("link", { name: "Any", exact: true }),
    ).toHaveAttribute("aria-current", "page");
  });

  test("submitting the search keeps the chips, and Clear drops them", async ({
    page,
  }) => {
    await page.goto("/dashboard/payments?type=order&currency=EUR");
    await expect(
      page.getByRole("link", { name: SAMPLE_ORDERS.euro, exact: true }),
    ).toBeVisible();

    await page.getByLabel("Search").fill(SAMPLE_EMAILS.fischer);
    await page.getByRole("button", { name: "Apply" }).click();
    await waitForSoftNavigation(page, /q=/);
    const params = new URL(page.url()).searchParams;
    expect(params.get("type")).toBe("order");
    expect(params.get("currency")).toBe("EUR");
    await expect(
      page.getByRole("link", { name: SAMPLE_ORDERS.euro, exact: true }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Clear" }).click();
    await waitForSoftNavigation(page, /\/dashboard\/payments$/);
    await expect(page.getByText(/\d+ payments/)).toBeVisible();
  });

  for (const { query, group, chip, inside, outside } of [
    {
      query: "status=COMPLETED",
      group: "Status",
      chip: "COMPLETED",
      inside: SAMPLE_ORDERS.bianchiCaptured,
      outside: SAMPLE_ORDERS.hassanDeclined,
    },
    {
      query: "type=order",
      group: "Type",
      chip: "Order",
      inside: SAMPLE_ORDERS.hassanDeclined,
      outside: null,
    },
    {
      query: "currency=EUR",
      group: "Currency",
      chip: "EUR",
      inside: SAMPLE_ORDERS.euro,
      outside: SAMPLE_ORDERS.hassanDeclined,
    },
  ]) {
    test(`?${query} deep-links to its chip and counts the matching rows`, async ({
      page,
    }) => {
      await page.goto(`/dashboard/payments?${query}`);
      await expect(page.getByText(/\d+ matching payments/)).toBeVisible();
      await expect(
        page
          .getByRole("list", { name: group, exact: true })
          .getByRole("link", { name: chip, exact: true }),
      ).toHaveAttribute("aria-current", "page");
      // Searched for, so the row is on page 1 whatever else is stored.
      await page.goto(`/dashboard/payments?${query}&q=${inside}`);
      await expect(
        page.getByRole("link", { name: inside, exact: true }),
      ).toBeVisible();
      if (outside) {
        await page.goto(`/dashboard/payments?${query}&q=${outside}`);
        await expect(
          page.getByText("No payments match your filters."),
        ).toBeVisible();
      }
    });
  }

  test("ignores a chip value outside its domain", async ({ page }) => {
    await page.goto(
      `/dashboard/payments?status=NOPE&type=refund&currency=usd1&q=${SAMPLE_ORDERS.hassanDeclined}`,
    );
    // Unfiltered by all three: the declined USD order is still listed, and
    // every group says Any.
    await expect(
      page.getByRole("link", {
        name: SAMPLE_ORDERS.hassanDeclined,
        exact: true,
      }),
    ).toBeVisible();
    for (const group of ["Status", "Type", "Currency"]) {
      await expect(
        page
          .getByRole("list", { name: group, exact: true })
          .getByRole("link", { name: "Any", exact: true }),
      ).toHaveAttribute("aria-current", "page");
    }
  });

  test("chips that match nothing show the filtered empty state, and page 1 keeps them", async ({
    page,
  }) => {
    await page.goto(
      `/dashboard/payments?q=${SAMPLE_EMAILS.chen}&currency=EUR&status=COMPLETED`,
    );
    await expect(
      page.getByText("No payments match your filters."),
    ).toBeVisible();
    await expect(
      page.getByText(
        "Adjust the search, dates or chips, or clear the filters.",
      ),
    ).toBeVisible();

    // A page past the end links back to page 1 with every filter kept.
    await page.goto(
      "/dashboard/payments?page=99&q=ORD&from=2020-01-01&to=2099-12-31&status=COMPLETED&type=order&currency=USD",
    );
    const firstPage = page.getByRole("link", { name: "Go to page 1" });
    await expect(firstPage).toBeVisible();
    const href = new URL(
      (await firstPage.getAttribute("href")) ?? "",
      page.url(),
    );
    expect(Object.fromEntries(href.searchParams)).toEqual({
      q: "ORD",
      from: "2020-01-01",
      to: "2099-12-31",
      status: "COMPLETED",
      type: "order",
      currency: "USD",
    });
  });

  test("offline there is no PayPal sync scope to set", async ({ page }) => {
    await page.goto("/dashboard/payments");
    await expect(page.getByLabel("Search")).toBeVisible();
    await expect(page.getByTestId("sync-filters")).toHaveCount(0);
    await expect(page.getByText(/PayPal sync scope/)).toHaveCount(0);
  });
});
