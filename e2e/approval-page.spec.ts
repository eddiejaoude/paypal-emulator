import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { authed } from "./support/api";

/**
 * The buyer approval interstitial: browsers opening an order's approve link
 * get a real Approve/Cancel choice (with return_url / cancel_url redirects
 * like production), while scripts keep instant approval.
 *
 * @action approveOrderAction
 */

const MOCK = "/api/mock";

/**
 * Click a button and wait for its effect, re-clicking if the first click
 * landed before React hydrated (production pages hydrate fast, but a click
 * dispatched a few ms early is silently swallowed).
 */
async function clickUntil(
  page: Page,
  buttonName: string,
  effect: () => Promise<void>,
): Promise<void> {
  const button = page.getByRole("button", { name: buttonName });
  await expect(button).toBeVisible();
  await expect(async () => {
    if (await button.isVisible()) await button.click();
    await effect();
  }).toPass({ timeout: 10_000 });
}

async function createOrder(
  request: APIRequestContext,
  applicationContext?: Record<string, string>,
): Promise<{ id: string; approveUrl: string }> {
  const res = await request.post(`${MOCK}/v2/checkout/orders`, {
    headers: await authed(request),
    data: {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: "55.00" } }],
      ...(applicationContext && { application_context: applicationContext }),
    },
  });
  expect(res.status()).toBe(201);
  const body = (await res.json()) as {
    id: string;
    links: Array<{ rel: string; href: string }>;
  };
  const approveUrl = body.links.find((l) => l.rel === "approve")?.href ?? "";
  expect(approveUrl).toContain("/approve?token=");
  return { id: body.id, approveUrl };
}

test.describe("Buyer approval page", () => {
  test("approve link opens the checkout page; Approve follows return_url with token & PayerID", async ({
    page,
    request,
    baseURL,
  }) => {
    const { id, approveUrl } = await createOrder(request, {
      return_url: `${baseURL}/dashboard/payments?e2e=return`,
      cancel_url: `${baseURL}/dashboard/payments?e2e=cancel`,
    });

    // Browser navigation content-negotiates into the interstitial page
    await page.goto(approveUrl);
    await expect(page).toHaveURL(/\/approve\?token=/);
    await expect(page.getByText("$55.00")).toBeVisible();
    await expect(page.getByText(id)).toBeVisible();

    await clickUntil(page, "Approve payment", async () => {
      await page.waitForURL(/e2e=return/, { timeout: 2_000 });
    });
    const landed = new URL(page.url());
    expect(landed.searchParams.get("token")).toBe(id);
    expect(landed.searchParams.get("PayerID")).toBe("MOCKPAYER123");

    // The approval is real — capture now succeeds
    const capture = await request.post(
      `${MOCK}/v2/checkout/orders/${id}/capture`,
      { headers: await authed(request) },
    );
    expect(capture.status()).toBe(201);
  });

  test("Cancel follows cancel_url with the token and leaves the order unapproved", async ({
    page,
    request,
    baseURL,
  }) => {
    const { id, approveUrl } = await createOrder(request, {
      cancel_url: `${baseURL}/dashboard/payments?e2e=cancel`,
    });

    await page.goto(approveUrl);
    await clickUntil(page, "Cancel and return", async () => {
      await page.waitForURL(/e2e=cancel/, { timeout: 2_000 });
    });
    expect(new URL(page.url()).searchParams.get("token")).toBe(id);

    // Nothing was approved — the onCancel case a handler must survive
    const capture = await request.post(
      `${MOCK}/v2/checkout/orders/${id}/capture`,
      { headers: await authed(request) },
    );
    expect(capture.status()).toBe(422);
    const body = (await capture.json()) as {
      details: Array<{ issue: string }>;
    };
    expect(body.details[0].issue).toBe("ORDER_NOT_APPROVED");
  });

  test("without application_context the page settles into explanatory states", async ({
    page,
    request,
  }) => {
    const { id, approveUrl } = await createOrder(request);

    await page.goto(approveUrl);
    await clickUntil(page, "Approve payment", async () => {
      await expect(page.getByText("Order approved")).toBeVisible({
        timeout: 2_000,
      });
    });

    const order = await request.get(`${MOCK}/v2/checkout/orders/${id}`, {
      headers: await authed(request),
    });
    expect(((await order.json()) as { status: string }).status).toBe(
      "APPROVED",
    );

    // Revisiting shows the already-approved state instead of buttons
    await page.goto(approveUrl);
    await expect(page.getByText(/Already approved/)).toBeVisible();
  });

  test("scripts fetching the approve link still approve instantly", async ({
    request,
  }) => {
    const { id, approveUrl } = await createOrder(request);

    // APIRequestContext sends Accept: */* — no HTML negotiation
    const res = await request.get(approveUrl);
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { message: string };
    expect(body.message).toContain("APPROVED");

    const capture = await request.post(
      `${MOCK}/v2/checkout/orders/${id}/capture`,
      { headers: await authed(request) },
    );
    expect(capture.status()).toBe(201);
  });

  test("subscription approval page activates an APPROVAL_PENDING subscription", async ({
    page,
    request,
  }) => {
    const res = await request.post(`${MOCK}/v1/billing/subscriptions`, {
      headers: await authed(request),
      data: {
        plan_id: "P-7K23456789",
        subscriber: { email_address: "approval-page@test.example.com" },
      },
    });
    const { id, status } = (await res.json()) as {
      id: string;
      status: string;
    };
    expect(status).toBe("APPROVAL_PENDING");

    await page.goto(`/approve?token=${id}`);
    await page.getByRole("button", { name: "Approve payment" }).click();
    await expect(page.getByText("Subscription approved")).toBeVisible();

    const get = await request.get(`${MOCK}/v1/billing/subscriptions/${id}`, {
      headers: await authed(request),
    });
    expect(((await get.json()) as { status: string }).status).toBe("ACTIVE");
  });
});
