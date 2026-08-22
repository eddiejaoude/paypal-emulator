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
  });

  test("order id links to the detail page", async ({ page }) => {
    await page.goto("/dashboard/payments?q=ORD-8F3K2P");
    await page.getByRole("link", { name: "ORD-8F3K2P", exact: true }).click();
    await expect(page).toHaveURL(/\/dashboard\/payments\/ORD-8F3K2P/);
    await expect(page.getByText("ORD-8F3K2P").first()).toBeVisible();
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
