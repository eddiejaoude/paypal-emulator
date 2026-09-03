import { test, expect } from "@playwright/test";

/**
 * Handler coverage report — per-event-type verdicts on what the developer's
 * webhook handler has proven it can process. The e2e environment has no
 * STUDIO_FORWARD_URL, so nothing is ever "covered": seen types read
 * "Not forwarded" and unseen types offer a Simulate link.
 */

const MOCK = "/api/mock";

test.describe("Handler coverage", () => {
  test("reports per-type status against real delivery data", async ({
    page,
    request,
  }) => {
    // Guarantee at least one PAYMENT.CAPTURE.COMPLETED event exists,
    // independent of which other specs ran first.
    const create = await request.post(`${MOCK}/v2/checkout/orders`, {
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "21.00" } }],
      },
    });
    const { id } = (await create.json()) as { id: string };
    await request.get(`${MOCK}/approve?token=${id}`);
    await request.post(`${MOCK}/v2/checkout/orders/${id}/capture`);

    await page.goto("/dashboard/webhooks");
    const section = page.locator("section", {
      has: page.getByRole("heading", { name: "Handler Coverage" }),
    });
    await expect(section).toBeVisible();

    // No forward target in the e2e environment → nothing can be covered,
    // and all 15 critical types (of the 20 tracked) are gaps.
    await expect(
      section.getByText("0 of 20 event types covered · 15 critical gaps"),
    ).toBeVisible();

    // A seen-but-never-forwarded type explains what's missing
    const captureRow = section.locator("li", {
      hasText: "PAYMENT.CAPTURE.COMPLETED",
    });
    await expect(
      captureRow.getByText("Not forwarded", { exact: true }),
    ).toBeVisible();
    await expect(captureRow.getByText(/set STUDIO_FORWARD_URL/)).toBeVisible();

    // A never-seen simulatable type links to the Sandbox simulator
    const approvedRow = section.locator("li", {
      hasText: "CHECKOUT.ORDER.APPROVED",
    });
    await expect(
      approvedRow.getByText("Never seen", { exact: true }),
    ).toBeVisible();

    // A type only PayPal can fire has no Simulate link — the row says how it
    // really arrives instead of looking like a broken gap.
    const reversedRow = section.locator("li", {
      hasText: "PAYMENT.CAPTURE.REVERSED",
    });
    await expect(reversedRow.getByText(/no API call fires it/)).toBeVisible();
  });

  test("gap rows deep-link into the Sandbox simulator with the type preselected", async ({
    page,
  }) => {
    await page.goto("/dashboard/webhooks");
    const approvedRow = page.locator("li", {
      hasText: "CHECKOUT.ORDER.APPROVED",
    });
    await approvedRow
      .getByRole("link", { name: /Simulate one from the Sandbox/ })
      .click();

    await expect(page).toHaveURL(/\/dashboard\/sandbox\?simulate=/);
    await expect(page.getByLabel("Event type")).toHaveValue(
      "CHECKOUT.ORDER.APPROVED",
    );
  });
});
