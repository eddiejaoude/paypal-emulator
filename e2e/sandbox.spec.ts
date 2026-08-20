import { test, expect } from "@playwright/test";

/**
 * The Sandbox API tester driven through the UI — create, fail an unapproved
 * capture the way real PayPal would, approve, capture.
 */

test.describe("Sandbox page", () => {
  test('shows emulator badging in offline mode, never "Live calls"', async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");
    await expect(
      page.getByText("Offline mode — running against the built-in emulator"),
    ).toBeVisible();
    await expect(page.getByText("Emulator calls")).toBeVisible();
    await expect(page.getByText("Live calls")).not.toBeVisible();
  });

  test("create → capture(422) → approve → capture(201) flow via the form", async ({
    page,
    request,
  }) => {
    await page.goto("/dashboard/sandbox");

    // Step 1: create an order
    await page.getByLabel("Amount").fill("12.34");
    await page
      .getByRole("button", { name: "POST /v2/checkout/orders", exact: true })
      .click();
    await expect(page.getByText("201 Created").first()).toBeVisible();

    // The capture field auto-fills with the created order id
    const orderId = await page.getByLabel("Order ID").inputValue();
    expect(orderId).toMatch(/^ORD-/);

    // Step 2: capture before approval — the emulator teaches the real 422
    await page.getByRole("button", { name: /orders\/\{id\}\/capture/ }).click();
    await expect(
      page.getByText(/Capture requires the order to be in APPROVED status/),
    ).toBeVisible();

    // Approve (offline approval is instant) and capture again
    await request.get(`/api/mock/approve?token=${orderId}`);
    await page.getByRole("button", { name: /orders\/\{id\}\/capture/ }).click();
    await expect(page.getByText("201 Created").first()).toBeVisible();
    // Scope to the response viewer — the capture id also appears in the
    // sidebar activity feed now that emulator events are always recorded.
    await expect(
      page.locator("pre").filter({ hasText: `CAP-${orderId.slice(4)}` }),
    ).toBeVisible();
  });

  test("amount field rejects non-numeric input via validation", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandbox");
    const amount = page.getByLabel("Amount");
    await amount.fill("abc");
    await page
      .getByRole("button", { name: "POST /v2/checkout/orders", exact: true })
      .click();
    // Browser-native pattern validation blocks submission
    const invalid = await amount.evaluate(
      (el) => !(el as HTMLInputElement).checkValidity(),
    );
    expect(invalid).toBe(true);
  });
});
