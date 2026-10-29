import { test, expect } from "./support/coverage-fixture";
import { gotoDashboard } from "./support/navigation";
import { MOCK, authed } from "./support/api";
import {
  SAMPLE_AUTHORIZATIONS,
  SAMPLE_DISPUTES,
  SAMPLE_EMAILS,
  SAMPLE_EVENTS,
  SAMPLE_NAMES,
  SAMPLE_ORDERS,
  SAMPLE_PLAN_NAMES,
  SAMPLE_RETRY_REQUEST_ID,
  SAMPLE_SUBSCRIBERS,
} from "@/lib/sample-ids";
import { at } from "@/tests/support/at";

/**
 * The seeded dataset must let a first-run user SEE every feature: every
 * interactive order state, magic amounts, currency/display-name variety,
 * every dispute outcome, and a webhook feed that explains the data.
 */

test.describe("Seeded showcase data", () => {
  test("every interactive order state is one click away", async ({ page }) => {
    // Ready-to-capture order (APPROVED, CAPTURE intent)
    await gotoDashboard(
      page,
      `/dashboard/payments?q=${SAMPLE_ORDERS.readyToCapture}`,
    );
    const capRow = page
      .locator("tbody tr")
      .filter({ hasText: SAMPLE_ORDERS.readyToCapture });
    await expect(capRow.getByText("APPROVED", { exact: true })).toBeVisible();
    await expect(
      capRow.getByRole("button", { name: "Capture", exact: true }),
    ).toBeVisible();
    await expect(capRow.getByText(SAMPLE_NAMES.wu)).toBeVisible();

    // Ready-to-authorize order (APPROVED, AUTHORIZE intent)
    await gotoDashboard(
      page,
      `/dashboard/payments?q=${SAMPLE_ORDERS.readyToAuthorize}`,
    );
    const authRow = page
      .locator("tbody tr")
      .filter({ hasText: SAMPLE_ORDERS.readyToAuthorize });
    await expect(
      authRow.getByRole("button", { name: "Authorize", exact: true }),
    ).toBeVisible();

    // Reserved funds (AUTHORIZED): capture or void
    await gotoDashboard(
      page,
      `/dashboard/payments?q=${SAMPLE_ORDERS.authorized}`,
    );
    const reservedRow = page
      .locator("tbody tr")
      .filter({ hasText: SAMPLE_ORDERS.authorized });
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
    await gotoDashboard(page, `/dashboard/payments?q=${SAMPLE_ORDERS.euro}`);
    const eurRow = page
      .locator("tbody tr")
      .filter({ hasText: SAMPLE_ORDERS.euro });
    await expect(eurRow.getByText(SAMPLE_NAMES.fischer)).toBeVisible();
    await expect(eurRow.getByText("€129.50")).toBeVisible();
  });

  test("the seeded magic-amount order really declines", async ({
    page,
    request,
  }) => {
    // The seeded .19 order exists as PENDING with an explanatory name
    await gotoDashboard(
      page,
      `/dashboard/payments?q=${SAMPLE_ORDERS.magicDecline}`,
    );
    const row = page
      .locator("tbody tr")
      .filter({ hasText: SAMPLE_ORDERS.magicDecline });
    await expect(row.getByText(SAMPLE_NAMES.magicDecline)).toBeVisible();

    // Approve + capture → the documented INSTRUMENT_DECLINED experience
    await request.get(`${MOCK}/approve?token=${SAMPLE_ORDERS.magicDecline}`);
    const capture = await request.post(
      `${MOCK}/v2/checkout/orders/${SAMPLE_ORDERS.magicDecline}/capture`,
      { headers: await authed(request) },
    );
    expect(capture.status()).toBe(422);
    const body = (await capture.json()) as {
      details: Array<{ issue: string }>;
    };
    expect(at(body.details, 0).issue).toBe("INSTRUMENT_DECLINED");
  });

  test("all three dispute outcomes are represented", async ({ page }) => {
    await gotoDashboard(page, "/dashboard/disputes");
    await expect(
      page
        .locator(`tr[id="${SAMPLE_DISPUTES.needsResponse}"]`)
        .getByText("Needs response"),
    ).toBeVisible();
    await expect(
      page
        .locator(`tr[id="${SAMPLE_DISPUTES.buyerWon}"]`)
        .getByText("Buyer won"),
    ).toBeVisible();
    await expect(
      page
        .locator(`tr[id="${SAMPLE_DISPUTES.sellerWon}"]`)
        .getByText("Seller won"),
    ).toBeVisible();
    // The buyer on the resolved dispute matches the disputed order's owner
    await expect(
      page
        .locator(`tr[id="${SAMPLE_DISPUTES.buyerWon}"]`)
        .getByText(SAMPLE_EMAILS.park),
    ).toBeVisible();
  });

  test("the event feed explains the seeded states", async ({ page }) => {
    // Suspension story: payment failed → suspended (marcus)
    await gotoDashboard(
      page,
      `/dashboard/webhooks?event=${SAMPLE_EVENTS.subscriptionPaymentFailed}`,
    );
    let dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("BILLING.SUBSCRIPTION.PAYMENT.FAILED");
    await expect(dialog).toContainText(SAMPLE_SUBSCRIBERS.obi);
    await page.keyboard.press("Escape");

    // The authorization behind the AUTHORIZED showcase order
    await gotoDashboard(
      page,
      `/dashboard/webhooks?event=${SAMPLE_EVENTS.authorizationCreated}`,
    );
    dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(SAMPLE_AUTHORIZATIONS.authorized);

    // The dispute events behind the seeded dispute rows
    await gotoDashboard(
      page,
      `/dashboard/webhooks?event=${SAMPLE_EVENTS.disputeCreated}`,
    );
    dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(SAMPLE_DISPUTES.needsResponse);
  });

  test("plan intervals cover weekly billing", async ({ page }) => {
    await gotoDashboard(page, "/dashboard/subscriptions");
    await expect(
      page.getByText(SAMPLE_PLAN_NAMES.snackBoxWeekly).first(),
    ).toBeVisible();
    await expect(page.getByText("/ week").first()).toBeVisible();
  });

  test("sample API requests populate the inspector and demo the explainer", async ({
    page,
  }) => {
    // The unfiltered page is the newest 100 calls, and every spec that ran
    // before this one on the same server proxied calls of its own, so the
    // seeded rows sink past that window as the suite grows (the
    // integration/batch-13 gate had the seeded 422 at 102nd). Each seeded row
    // is reached through the filter a timeline links with instead, which
    // names it however many calls came after it. The seeded token exchange
    // carries neither a resource nor a PayPal-Request-Id, so no filter names
    // it and this test does not look for it.
    await gotoDashboard(
      page,
      `/dashboard/requests?resource=${SAMPLE_ORDERS.chenCaptured}`,
    );
    const row422 = page
      .locator("tbody tr")
      .filter({
        hasText: `/v2/checkout/orders/${SAMPLE_ORDERS.chenCaptured}/capture`,
      })
      .filter({ hasText: "422" })
      .first();
    await expect(row422).toBeVisible();

    // Expanding the seeded failure shows the inline explainer out of the box
    await row422.getByRole("button", { name: /Expand request POST/ }).click();
    await expect(page.getByText("What this error means")).toBeVisible();
    await expect(
      page.getByText("ORDER_NOT_APPROVED", { exact: true }).first(),
    ).toBeVisible();

    // The seeded retry story: the 429 and the 201 that retried it share one
    // PayPal-Request-Id, and that id names exactly the pair
    await gotoDashboard(
      page,
      `/dashboard/requests?requestId=${SAMPLE_RETRY_REQUEST_ID}`,
    );
    const retryRows = page
      .locator("tbody tr")
      .filter({ hasText: "/v2/checkout/orders" });
    await expect(retryRows).toHaveCount(2);
    await expect(retryRows.filter({ hasText: "429" })).toHaveCount(1);
    await expect(retryRows.filter({ hasText: "201" })).toHaveCount(1);
  });
});
