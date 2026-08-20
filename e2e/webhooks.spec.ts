import { test, expect } from "@playwright/test";

test.describe("Webhooks page", () => {
  test("shows seeded events and endpoints", async ({ page }) => {
    await page.goto("/dashboard/webhooks");
    await expect(
      page.getByText("PAYMENT.CAPTURE.COMPLETED").first(),
    ).toBeVisible();
    await expect(
      page.getByText("https://yourapp.com/api/webhooks/paypal").first(),
    ).toBeVisible();
  });

  test("clicking an event opens the payload drawer; Escape closes it", async ({
    page,
  }) => {
    await page.goto("/dashboard/webhooks");
    // Target the seeded event by id — later specs post newer capture events.
    await page.getByRole("button", { name: /MOCK-RCV-001/ }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    // Payload is fetched on demand and rendered as JSON
    await expect(dialog).toContainText("CAP-8F3K2P");
    await expect(
      dialog.getByText("Delivery attempts", { exact: false }),
    ).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
  });

  test("?event= deep link opens the drawer directly", async ({ page }) => {
    await page.goto("/dashboard/webhooks?event=MOCK-RCV-001");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("MOCK-RCV-001");
  });

  test("endpoint delete asks for confirmation and can be cancelled", async ({
    page,
  }) => {
    await page.goto("/dashboard/webhooks");
    await page
      .getByRole("button", {
        name: /Delete webhook endpoint https:\/\/yourapp\.com\/api\/webhooks\/paypal-refunds/,
      })
      .click();

    await expect(
      page.getByText(/Delete this endpoint from your PayPal app\?/),
    ).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(
      page.getByText(/Delete this endpoint from your PayPal app\?/),
    ).not.toBeVisible();
    // Endpoint still present after cancelling
    await expect(
      page.getByText("https://yourapp.com/api/webhooks/paypal-refunds"),
    ).toBeVisible();
  });
});
