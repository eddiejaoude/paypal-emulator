import { expect, test } from "@playwright/test";

test("completes an approved checkout", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Continue to PayPal" }).click();

  await expect(
    page.getByRole("heading", { name: "Approve test payment" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Approve payment" }).click();

  await expect(
    page.getByRole("heading", { name: "Complete your order" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Capture payment" }).click();

  await expect(
    page.getByRole("heading", { name: "Your morning ritual is on its way" }),
  ).toBeVisible();
  await expect(page.getByText("$48.00")).toBeVisible();
});

test("returns a cancelled checkout without capture", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Continue to PayPal" }).click();
  await page.getByRole("link", { name: "Cancel checkout" }).click();

  await expect(
    page.getByRole("heading", { name: "No payment was captured" }),
  ).toBeVisible();
});
