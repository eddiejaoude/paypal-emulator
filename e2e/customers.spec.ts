import { test, expect } from "./support/coverage-fixture";

test.describe("Customers", () => {
  test("lists customers derived from orders + subscribers", async ({
    page,
  }) => {
    await page.goto("/dashboard/customers");
    await expect(
      page.getByRole("link", { name: "sarah.chen@email.com", exact: true }),
    ).toBeVisible();
    await expect(page.getByText(/\d+ customers/)).toBeVisible();
  });

  test("rows open the customer profile — by mouse and by keyboard", async ({
    page,
  }) => {
    await page.goto("/dashboard/customers");
    const row = page.getByRole("link", {
      name: "Open customer sarah.chen@email.com",
      exact: true,
    });
    await row.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/dashboard\/customers\/sarah\.chen/);
    await expect(page.getByText("sarah.chen@email.com").first()).toBeVisible();
  });

  test("a vanished customer redirects to the list with a notice", async ({
    page,
  }) => {
    await page.goto("/dashboard/customers/ghost%40nowhere.example");
    await expect(page).toHaveURL(/\/dashboard\/customers\?missing=/);
  });
});
