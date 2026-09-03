import { test, expect } from "./support/coverage-fixture";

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

  test("the event feed reports acceptance honestly with no forward target", async ({
    page,
  }) => {
    // Seeded samples arrive pre-marked "delivered", which is what used to
    // put a 92% delivery rate next to a coverage panel reporting that nothing
    // had ever been delivered. With no STUDIO_FORWARD_URL nothing real has
    // been offered to a handler, so there is no percentage to show.
    await page.goto("/dashboard/webhooks");
    const feed = page.locator("section", {
      has: page.getByRole("heading", { name: "Event Feed" }),
    });
    await expect(feed.getByText("No real deliveries yet")).toBeVisible();
    await expect(feed.getByText(/% handler acceptance/)).toHaveCount(0);
    await expect(feed.getByText(/% delivery rate/)).toHaveCount(0);
  });

  test("clicking an event opens the payload drawer; Escape closes it", async ({
    page,
  }) => {
    // Earlier specs push newer events into the feed, so don't depend on any
    // particular event being on page 1 — the first row works for the
    // open/close mechanics.
    await page.goto("/dashboard/webhooks");
    await page
      .getByRole("button", { name: /Inspect / })
      .first()
      .click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText("Delivery attempts", { exact: false }),
    ).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
  });

  test("?event= deep link opens the drawer with its payload", async ({
    page,
  }) => {
    await page.goto("/dashboard/webhooks?event=MOCK-RCV-001");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("MOCK-RCV-001");
    // Payload is fetched on demand and rendered as JSON
    await expect(dialog).toContainText("CAP-8F3K2P");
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
