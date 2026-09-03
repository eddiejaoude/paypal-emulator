import { test, expect } from "./support/coverage-fixture";
import { authed } from "./support/api";

/**
 * The seeded dataset must let a first-run user SEE every feature: every
 * interactive order state, magic amounts, currency/display-name variety,
 * every dispute outcome, and a webhook feed that explains the data.
 */

const MOCK = "/api/mock";

test.describe("Seeded showcase data", () => {
  test("every interactive order state is one click away", async ({ page }) => {
    // Ready-to-capture order (APPROVED, CAPTURE intent)
    await page.goto("/dashboard/payments?q=ORD-APCAP1");
    const capRow = page.locator("tbody tr").filter({ hasText: "ORD-APCAP1" });
    await expect(capRow.getByText("APPROVED", { exact: true })).toBeVisible();
    await expect(
      capRow.getByRole("button", { name: "Capture", exact: true }),
    ).toBeVisible();
    await expect(capRow.getByText("Daniel Wu")).toBeVisible();

    // Ready-to-authorize order (APPROVED, AUTHORIZE intent)
    await page.goto("/dashboard/payments?q=ORD-APAUT1");
    const authRow = page.locator("tbody tr").filter({ hasText: "ORD-APAUT1" });
    await expect(
      authRow.getByRole("button", { name: "Authorize", exact: true }),
    ).toBeVisible();

    // Reserved funds (AUTHORIZED): capture or void
    await page.goto("/dashboard/payments?q=ORD-AUTHZ1");
    const reservedRow = page
      .locator("tbody tr")
      .filter({ hasText: "ORD-AUTHZ1" });
    await expect(
      reservedRow.getByText("AUTHORIZED", { exact: true }),
    ).toBeVisible();
    await expect(
      reservedRow.getByRole("button", { name: "Capture", exact: true }),
    ).toBeVisible();
    await expect(
      reservedRow.getByRole("button", { name: "Void", exact: true }),
    ).toBeVisible();

    // Currency + display-name variety
    await page.goto("/dashboard/payments?q=ORD-EU4021");
    const eurRow = page.locator("tbody tr").filter({ hasText: "ORD-EU4021" });
    await expect(eurRow.getByText("Lena Fischer")).toBeVisible();
    await expect(eurRow.getByText("€129.50")).toBeVisible();
  });

  test("the seeded magic-amount order really declines", async ({
    page,
    request,
  }) => {
    // The seeded .19 order exists as PENDING with an explanatory name
    await page.goto("/dashboard/payments?q=ORD-MAGIC1");
    const row = page.locator("tbody tr").filter({ hasText: "ORD-MAGIC1" });
    await expect(row.getByText("Magic: always declines")).toBeVisible();

    // Approve + capture → the documented INSTRUMENT_DECLINED experience
    await request.get(`${MOCK}/approve?token=ORD-MAGIC1`);
    const capture = await request.post(
      `${MOCK}/v2/checkout/orders/ORD-MAGIC1/capture`,
      { headers: await authed(request) },
    );
    expect(capture.status()).toBe(422);
    const body = (await capture.json()) as {
      details: Array<{ issue: string }>;
    };
    expect(body.details[0].issue).toBe("INSTRUMENT_DECLINED");
  });

  test("all three dispute outcomes are represented", async ({ page }) => {
    await page.goto("/dashboard/disputes");
    await expect(
      page.locator('tr[id="PP-D-SAMPLE-01"]').getByText("Needs response"),
    ).toBeVisible();
    await expect(
      page.locator('tr[id="PP-D-SAMPLE-02"]').getByText("Buyer won"),
    ).toBeVisible();
    await expect(
      page.locator('tr[id="PP-D-SAMPLE-03"]').getByText("Seller won"),
    ).toBeVisible();
    // The buyer on the resolved dispute matches the disputed order's owner
    await expect(
      page.locator('tr[id="PP-D-SAMPLE-02"]').getByText("james.park@email.com"),
    ).toBeVisible();
  });

  test("the event feed explains the seeded states", async ({ page }) => {
    // Suspension story: payment failed → suspended (marcus)
    await page.goto("/dashboard/webhooks?event=MOCK-RCV-008");
    let dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("BILLING.SUBSCRIPTION.PAYMENT.FAILED");
    await expect(dialog).toContainText("I-KX8Y7MMAJL0W");
    await page.keyboard.press("Escape");

    // The authorization behind the AUTHORIZED showcase order
    await page.goto("/dashboard/webhooks?event=MOCK-RCV-010");
    dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("AUTH-AUTHZ1");

    // The dispute events behind the seeded dispute rows
    await page.goto("/dashboard/webhooks?event=MOCK-RCV-011");
    dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("PP-D-SAMPLE-01");
  });

  test("plan intervals cover weekly billing", async ({ page }) => {
    await page.goto("/dashboard/subscriptions");
    await expect(page.getByText("Snack Box Weekly").first()).toBeVisible();
    await expect(page.getByText("/ week").first()).toBeVisible();
  });

  test("sample API requests populate the inspector and demo the explainer", async ({
    page,
  }) => {
    await page.goto("/dashboard/requests");

    // The seeded session is there: auth, create (429 → 201 retry), captures
    await expect(page.getByText("/v1/oauth2/token").first()).toBeVisible();
    const row422 = page
      .locator("tbody tr")
      .filter({ hasText: "/v2/checkout/orders/ORD-8F3K2P/capture" })
      .filter({ hasText: "422" })
      .first();
    await expect(row422).toBeVisible();

    // Expanding the seeded failure shows the inline explainer out of the box
    await row422.getByRole("button", { name: /Expand request POST/ }).click();
    await expect(page.getByText("What this error means")).toBeVisible();
    await expect(
      page.getByText("ORDER_NOT_APPROVED", { exact: true }).first(),
    ).toBeVisible();

    // The seeded rate-limit row is also present for the retry story
    await expect(
      page
        .locator("tbody tr")
        .filter({ hasText: "/v2/checkout/orders" })
        .filter({ hasText: "429" })
        .first(),
    ).toBeVisible();
  });
});
