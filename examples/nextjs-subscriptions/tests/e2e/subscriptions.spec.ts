import { type Browser, expect, type Page, test } from "@playwright/test";

/** The stub playwright.config.ts starts in PayPal Emulator's place. */
const STUB = process.env.PAYPAL_EMULATOR_STUB_URL ?? "http://127.0.0.1:4995";

/** Subscribe and approve, then return the new subscription's id. */
async function subscribe(page: Page): Promise<string> {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Pro monthly" }),
  ).toBeVisible();
  await expect(page.getByText("$20.00")).toBeVisible();
  await expect(page.getByText("Free for the first 14 days.")).toBeVisible();

  await page.getByRole("button", { name: "Subscribe" }).click();
  await expect(
    page.getByRole("heading", { name: "Approve test subscription" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Approve subscription" }).click();

  await expect(
    page.getByRole("heading", { name: "Your subscription is active" }),
  ).toBeVisible();
  const returned = new URL(page.url());
  expect(returned.pathname).toBe("/subscribe/return");
  const id = returned.searchParams.get("subscription_id");
  expect(id).toMatch(/^I-STUB\d+$/);
  return String(id);
}
/** The account page's value for one summary row, by its exact term. */
function summary(page: Page, term: string) {
  return page
    .locator(".summary > div")
    .filter({ has: page.getByText(term, { exact: true }) })
    .locator("dd");
}

/**
 * A second tab on the same account, opened before the first one acts: the
 * way a customer ends up pressing a button for a state that has moved on.
 */
async function secondTab(browser: Browser): Promise<Page> {
  const { baseURL } = test.info().project.use;
  const tab = await browser.newPage(baseURL ? { baseURL } : {});
  await tab.goto("/account");
  return tab;
}

async function simulate(page: Page, action: string, id: string) {
  const response = await page.request.post(
    `${STUB}/__test/${action}?id=${encodeURIComponent(id)}`,
  );
  expect(response.status()).toBe(204);
}

test("subscribes, approves, and is granted access by the activation webhook", async ({
  page,
}) => {
  const id = await subscribe(page);
  // The stub delivers BILLING.SUBSCRIPTION.ACTIVATED before it redirects, so
  // the handler has already granted access.
  await expect(page.getByText("Access granted")).toBeVisible();

  await page.getByRole("link", { name: "Go to your account" }).click();
  await expect(
    page.getByRole("heading", { name: "Your account" }),
  ).toBeVisible();
  await expect(summary(page, "PayPal status")).toHaveText("ACTIVE");
  await expect(summary(page, "Access")).toContainText("Access granted");
  await expect(summary(page, "Subscription")).toHaveText(id);
  await expect(
    page.getByRole("listitem").filter({
      hasText: "BILLING.SUBSCRIPTION.ACTIVATED",
    }),
  ).toContainText("Access granted: PayPal activated the subscription.");
  // Nothing is owed, so there is nothing to pay.
  await expect(
    page.getByRole("button", { name: "Pay outstanding balance" }),
  ).toHaveCount(0);
});

test("records each renewal once, and recovers from a failed payment", async ({
  page,
  browser,
}) => {
  const id = await subscribe(page);

  for (let cycle = 0; cycle < 3; cycle += 1) await simulate(page, "renew", id);
  // PayPal retries a delivery it thinks failed: the same sale must not count
  // twice.
  await simulate(page, "redeliver", id);

  await page.goto("/account");
  const sales = page.locator(".table tbody tr td:first-child");
  await expect(sales).toHaveText([
    `SALE-${id.slice(2)}-1`,
    `SALE-${id.slice(2)}-2`,
    `SALE-${id.slice(2)}-3`,
  ]);

  await simulate(page, "fail", id);
  await page.goto("/account");
  await expect(summary(page, "Access")).toContainText("Access revoked");
  await expect(summary(page, "PayPal status")).toHaveText("SUSPENDED");
  await expect(summary(page, "Outstanding balance")).toHaveText("$20.00");
  await expect(
    page.getByRole("listitem").filter({
      hasText: "BILLING.SUBSCRIPTION.PAYMENT.FAILED",
    }),
  ).toContainText("Past due: a payment failed and PayPal is retrying.");

  // A second tab still offering the button is how a customer forces a
  // capture with nothing owed.
  const stale = await secondTab(browser);

  await page.getByRole("button", { name: "Pay outstanding balance" }).click();
  await expect(page.getByRole("status")).toContainText(
    "PayPal collected the outstanding balance and resumed billing.",
  );
  // Capture alone would leave it SUSPENDED and never billed again.
  await expect(summary(page, "PayPal status")).toHaveText("ACTIVE");
  await expect(summary(page, "Access")).toContainText("Access granted");
  await expect(summary(page, "Outstanding balance")).toHaveText("$0.00");
  await expect(
    page.getByRole("button", { name: "Pay outstanding balance" }),
  ).toHaveCount(0);
  await expect(sales).toHaveCount(4);

  await stale.getByRole("button", { name: "Pay outstanding balance" }).click();
  const refusal = stale
    .getByRole("alert")
    .filter({ hasText: "Nothing is owed" });
  await expect(refusal).toBeFocused();
  await expect(refusal).toContainText(
    "Nothing is owed on this subscription, so PayPal had no balance to collect.",
  );
  await stale.close();
});

test("cancels, and shows PayPal's refusal of a second cancel", async ({
  page,
  browser,
}) => {
  await subscribe(page);
  await page.goto("/account");
  const stale = await secondTab(browser);

  await page.getByRole("button", { name: "Cancel subscription" }).click();
  await expect(page.getByRole("status")).toContainText(
    "PayPal canceled the subscription.",
  );
  await expect(summary(page, "PayPal status")).toHaveText("CANCELLED");
  await expect(summary(page, "Next billing")).toHaveText(
    "none, the subscription has ended",
  );
  await expect(summary(page, "Access")).toContainText("Access revoked");
  await expect(
    page.getByRole("button", { name: "Cancel subscription" }),
  ).toHaveCount(0);

  await stale.getByRole("button", { name: "Cancel subscription" }).click();
  await expect(
    stale.getByRole("alert").filter({ hasText: "PayPal refused" }),
  ).toContainText(
    "PayPal refused to cancel this subscription because it has already ended",
  );
  await stale.close();
});

test("resumes billing on a subscription suspended with nothing owed", async ({
  page,
}) => {
  const id = await subscribe(page);
  await simulate(page, "suspend", id);

  await page.goto("/account");
  await expect(summary(page, "PayPal status")).toHaveText("SUSPENDED");
  await expect(summary(page, "Access")).toContainText("Access revoked");
  await expect(
    page.getByRole("button", { name: "Pay outstanding balance" }),
  ).toHaveCount(0);

  await page.getByRole("button", { name: "Resume billing" }).click();
  await expect(page.getByRole("status")).toContainText(
    "PayPal resumed billing.",
  );
  await expect(summary(page, "PayPal status")).toHaveText("ACTIVE");
  await expect(summary(page, "Access")).toContainText("Access granted");
  await expect(
    page.getByRole("button", { name: "Resume billing" }),
  ).toHaveCount(0);
});

test("sends a customer whose billing did not resume to Check for updates, then Resume billing", async ({
  page,
}) => {
  const id = await subscribe(page);
  await simulate(page, "fail", id);
  await page.goto("/account");
  await expect(summary(page, "Outstanding balance")).toHaveText("$20.00");

  // PayPal accepts the capture, then answers 500 to the activate.
  await simulate(page, "fail-next-activate", id);
  await page.getByRole("button", { name: "Pay outstanding balance" }).click();
  const refusal = page
    .getByRole("alert")
    .filter({ hasText: "did not resume billing" });
  await expect(refusal).toBeFocused();
  await expect(refusal).toContainText(
    "PayPal collected the balance but did not resume billing:",
  );
  await expect(refusal).toContainText(
    "Check for updates, then select Resume billing to try again.",
  );
  // The message names a button this page cannot show yet: a returned state
  // does not render the page again, so it still offers the payment.
  await expect(
    page.getByRole("button", { name: "Resume billing" }),
  ).toHaveCount(0);

  await page.getByRole("link", { name: "Check for updates" }).click();
  await expect(summary(page, "Outstanding balance")).toHaveText("$0.00");
  await expect(summary(page, "PayPal status")).toHaveText("SUSPENDED");
  await page.getByRole("button", { name: "Resume billing" }).click();
  await expect(page.getByRole("status")).toContainText(
    "PayPal resumed billing.",
  );
  await expect(summary(page, "PayPal status")).toHaveText("ACTIVE");
});

test("returns a buyer who does not approve to the cancel page", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Subscribe" }).click();
  await page.getByRole("link", { name: "Cancel and return" }).click();
  await expect(
    page.getByRole("heading", { name: "You did not subscribe" }),
  ).toBeVisible();
  expect(new URL(page.url()).searchParams.get("subscription_id")).toMatch(
    /^I-STUB\d+$/,
  );
});

test("directs the developer to the catalog when the plan does not exist", async ({
  page,
}) => {
  await page.request.post(`${STUB}/__test/plan?available=0`);
  try {
    await page.goto("/");
    await expect(
      page.getByRole("heading", { name: "No plan can be offered right now" }),
    ).toBeVisible();
    await expect(
      page.getByText("PayPal Emulator has no plan P-OFFLINE-PRO_MONTHLY-USD."),
    ).toBeVisible();
    await expect(
      page.getByRole("link", {
        name: "Open the Catalog page in PayPal Emulator",
      }),
    ).toHaveAttribute("href", `${STUB}/dashboard/catalog`);
    await expect(page.getByRole("button", { name: "Subscribe" })).toHaveCount(
      0,
    );
  } finally {
    await page.request.post(`${STUB}/__test/plan?available=1`);
  }
});
