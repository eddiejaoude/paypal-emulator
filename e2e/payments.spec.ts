import { test, expect } from "@playwright/test";

test.describe("Payments", () => {
  test("the old /dashboard/orders URL permanently redirects here", async ({
    page,
  }) => {
    // The route was renamed Orders → Payments; old links and bookmarks must
    // keep working, filters included (redirects pass the query through).
    await page.goto("/dashboard/orders?q=ORD-8F3K2P");
    await expect(page).toHaveURL(/\/dashboard\/payments\?q=ORD-8F3K2P/);
    await expect(
      page.getByRole("link", { name: "ORD-8F3K2P", exact: true }),
    ).toBeVisible();
  });

  test("lists seeded orders with pagination summary", async ({ page }) => {
    await page.goto("/dashboard/payments");
    await expect(page.getByText(/\d+ payments/)).toBeVisible();
    // The seeded order may sit on any page as tests create newer orders —
    // find it through the search filter (position-independent).
    await page.goto("/dashboard/payments?q=ORD-8F3K2P");
    await expect(
      page.getByRole("link", { name: "ORD-8F3K2P", exact: true }),
    ).toBeVisible();
  });

  test("expanding a row shows the payment timeline (keyboard-accessible)", async ({
    page,
  }) => {
    await page.goto("/dashboard/payments?q=ORD-8F3K2P");
    // The accessible name flips Expand→Collapse on toggle, so match both.
    const expander = page.getByRole("button", {
      name: /timeline for payment ORD-8F3K2P/,
    });
    await expect(expander).toBeVisible();
    await expect(expander).toHaveAttribute("aria-expanded", "false");
    await expander.click();
    await expect(expander).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByText("Payment timeline")).toBeVisible();
    // A completed ORDER keeps capture language — that lifecycle is real.
    await expect(page.getByText("Payment captured").first()).toBeVisible();
  });

  test("order id links to the detail page", async ({ page }) => {
    await page.goto("/dashboard/payments?q=ORD-8F3K2P");
    await page.getByRole("link", { name: "ORD-8F3K2P", exact: true }).click();
    await expect(page).toHaveURL(/\/dashboard\/payments\/ORD-8F3K2P/);
    await expect(page.getByText("ORD-8F3K2P").first()).toBeVisible();
    // Order detail keeps "Captured" — an order's capture is a real event.
    await expect(page.getByText("Captured", { exact: true })).toBeVisible();
  });

  test("a vanished order redirects to the list with a notice", async ({
    page,
  }) => {
    await page.goto("/dashboard/payments/ORD-DOESNOTEXIST");
    await expect(page).toHaveURL(/\/dashboard\/payments\?missing=/);
    await expect(page.getByText(/ORD-DOESNOTEXIST/)).toBeVisible();
  });

  test("orders created via the emulator appear in the list", async ({
    page,
    request,
  }) => {
    const res = await request.post("/api/mock/v2/checkout/orders", {
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "77.77" } }],
      },
    });
    const { id } = (await res.json()) as { id: string };

    await page.goto("/dashboard/payments");
    // The id also shows in the sidebar activity feed — assert the table link.
    await expect(
      page.getByRole("link", { name: id, exact: true }),
    ).toBeVisible();
  });

  test("a reporting transaction shows no intent, its reference pair, and no actions", async ({
    page,
  }) => {
    // The sample dataset seeds a Transaction Search reporting record — the
    // same shape a real sync writes — so this branch is testable offline.
    await page.goto("/dashboard/payments?q=7AB12345CD6789012");
    const row = page.locator("tr", {
      has: page.getByRole("link", { name: "7AB12345CD6789012", exact: true }),
    });
    // Labelled by what it is; no invented CAPTURE/AUTHORIZE anywhere.
    await expect(row.getByText("Transaction", { exact: true })).toBeVisible();
    await expect(row.getByText(/CAPTURE|AUTHORIZE/)).toHaveCount(0);
    // The reference pair renders as what PayPal said it is (ODR → order).
    await expect(row.getByText("order 5O190127TN364715T")).toBeVisible();
    // No lifecycle buttons: a transaction_id is not necessarily a capture id.
    await expect(
      row.getByRole("button", { name: /Refund|Capture|Authorize|Void|Settle/ }),
    ).toHaveCount(0);

    // The expanded timeline speaks reporting language: status S means the
    // transaction completed successfully, not that it was a capture.
    await row
      .getByRole("button", { name: /timeline for payment 7AB12345CD6789012/ })
      .click();
    await expect(page.getByText("Transaction completed")).toBeVisible();
    await expect(page.getByText("Reported successful by PayPal")).toBeVisible();
    await expect(page.getByText(/captured/i)).toHaveCount(0);

    // Detail page: a Type card instead of an Intent card, reference intact,
    // and the same neutral wording — never "Captured".
    await page.goto("/dashboard/payments/7AB12345CD6789012");
    await expect(page.getByText("Type", { exact: true })).toBeVisible();
    await expect(page.getByText("Intent", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/Intent:/)).toHaveCount(0);
    await expect(page.getByText("order 5O190127TN364715T")).toBeVisible();
    await expect(page.getByText("Transaction completed")).toBeVisible();
    await expect(page.getByText(/captured/i)).toHaveCount(0);
  });

  test("separates Studio's row key from PayPal's transaction id", async ({
    page,
  }) => {
    // PayPal documents that a transaction ID is not unique in the reporting
    // system, so it cannot address one row. Studio keys rows itself; the UI
    // must never blur the two together.
    await page.goto("/dashboard/payments?q=7AB12345CD6789012");

    // The list shows PayPal's id — the one a developer recognises — under a
    // column that says whose id it is, plus the event code that tells rows
    // sharing a transaction_id apart.
    const row = page.locator("tr", {
      has: page.getByRole("link", { name: "7AB12345CD6789012", exact: true }),
    });
    await expect(
      page.getByRole("columnheader", { name: "PayPal ID" }),
    ).toBeVisible();
    await expect(row.getByText("event T0006")).toBeVisible();

    // Following the link lands on a URL keyed by the ROW, not by the
    // transaction id — and the two are visibly different values.
    await row.getByRole("link", { name: "7AB12345CD6789012" }).click();
    await page.waitForURL(/\/dashboard\/payments\/.+/);
    const rowKey = decodeURIComponent(
      new URL(page.url()).pathname.split("/").pop() ?? "",
    );
    expect(rowKey).not.toBe("7AB12345CD6789012");
    expect(rowKey).toContain("7AB12345CD6789012");

    // Both ids are on the page, each behind a label naming whose it is.
    await expect(page.getByText("PayPal transaction ID")).toBeVisible();
    await expect(page.getByText("Studio row key")).toBeVisible();
    await expect(page.getByText(rowKey, { exact: true })).toBeVisible();

    // A pre-row-key link — the bare transaction_id — still resolves while it
    // identifies exactly one row.
    await page.goto("/dashboard/payments/7AB12345CD6789012");
    await expect(page.getByText("Studio row key")).toBeVisible();
    await expect(page.getByText(rowKey, { exact: true })).toBeVisible();
  });

  test("labels each row by what it is, with intent only on orders", async ({
    page,
    request,
  }) => {
    const res = await request.post("/api/mock/v2/checkout/orders", {
      data: {
        intent: "AUTHORIZE",
        purchase_units: [{ amount: { currency_code: "USD", value: "88.88" } }],
      },
    });
    const { id } = (await res.json()) as { id: string };

    await page.goto(`/dashboard/payments?q=${id}`);
    const row = page.locator("tr", {
      has: page.getByRole("link", { name: id, exact: true }),
    });
    // Offline rows are Orders v2 orders: the Type column names the model and
    // shows the intent the order was genuinely created with.
    await expect(row.getByText("Order · AUTHORIZE")).toBeVisible();

    // Same on the detail page — the Intent card reflects the real value.
    await page.goto(`/dashboard/payments/${id}`);
    await expect(page.getByText("Intent", { exact: true })).toBeVisible();
    await expect(page.getByText("AUTHORIZE").first()).toBeVisible();
  });
});
