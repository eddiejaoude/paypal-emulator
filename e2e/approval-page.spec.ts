import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { MOCK, authed, createOrder, createSubscription } from "./support/api";
import { SDK_SHIM_ID, SDK_SHIM_PARAMS } from "@/lib/sdk-shim/protocol";
import { at } from "@/tests/support/at";

/**
 * The buyer approval interstitial: browsers opening an order's approve link
 * get a real Approve/Cancel choice (with return_url / cancel_url redirects
 * like production), while scripts keep instant approval.
 *
 * @action approveOrderAction
 */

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

/** The suite's approval fixture: a $55 order plus its buyer-facing link. */
async function pendingOrder(
  request: APIRequestContext,
  applicationContext?: Record<string, string>,
): Promise<{ id: string; approveUrl: string }> {
  const order = await createOrder(request, {
    amount: "55.00",
    applicationContext,
  });
  const approveUrl = order.links?.find((l) => l.rel === "approve")?.href ?? "";
  expect(approveUrl).toContain("/approve?token=");
  return { id: order.id, approveUrl };
}

test.describe("Buyer approval page", () => {
  test("approve link opens the checkout page; Approve follows return_url with token & PayerID", async ({
    page,
    request,
    baseURL,
  }) => {
    const { id, approveUrl } = await pendingOrder(request, {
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
    const { id, approveUrl } = await pendingOrder(request, {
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
    expect(at(body.details, 0).issue).toBe("ORDER_NOT_APPROVED");
  });

  test("payer-action from payment_source.paypal opens the same page; Approve follows experience_context.return_url", async ({
    page,
    request,
    baseURL,
  }) => {
    // PayPal's current wallet flow (#838): the redirects live under
    // payment_source.paypal.experience_context and the buyer follows
    // payer-action, not approve.
    const created = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "55.00" } }],
        payment_source: {
          paypal: {
            experience_context: {
              return_url: `${baseURL}/dashboard/payments?e2e=experience-return`,
              cancel_url: `${baseURL}/dashboard/payments?e2e=experience-cancel`,
            },
          },
        },
      },
    });
    expect(created.status()).toBe(200);
    const order = (await created.json()) as {
      id: string;
      status: string;
      links: Array<{ rel: string; href: string }>;
    };
    expect(order.status).toBe("PAYER_ACTION_REQUIRED");
    const payerAction =
      order.links.find((l) => l.rel === "payer-action")?.href ?? "";
    expect(payerAction).toContain("/approve?token=");

    await page.goto(payerAction);
    await expect(page.getByText(order.id)).toBeVisible();
    await clickUntil(page, "Approve payment", async () => {
      await page.waitForURL(/e2e=experience-return/, { timeout: 2_000 });
    });
    const landed = new URL(page.url());
    expect(landed.searchParams.get("token")).toBe(order.id);
    expect(landed.searchParams.get("PayerID")).toBe("MOCKPAYER123");

    const capture = await request.post(
      `${MOCK}/v2/checkout/orders/${order.id}/capture`,
      { headers: await authed(request) },
    );
    expect(capture.status()).toBe(201);
  });

  test("without application_context the page settles into explanatory states", async ({
    page,
    request,
  }) => {
    const { id, approveUrl } = await pendingOrder(request);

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
    const { id, approveUrl } = await pendingOrder(request);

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
    const { id, status } = await createSubscription(request, {
      email: "approval-page@test.example.com",
    });
    expect(status).toBe("APPROVAL_PENDING");

    await page.goto(`/approve?token=${id}`);
    await page.getByRole("button", { name: "Approve subscription" }).click();
    await expect(page.getByText("Subscription approved")).toBeVisible();

    const get = await request.get(`${MOCK}/v1/billing/subscriptions/${id}`, {
      headers: await authed(request),
    });
    expect(((await get.json()) as { status: string }).status).toBe("ACTIVE");
  });

  test("setup token approval page approves it for exchange without the SDK shim", async ({
    page,
    request,
  }) => {
    const headers = await authed(request);
    const created = await request.post(`${MOCK}/v3/vault/setup-tokens`, {
      headers,
      data: {
        payment_source: {
          paypal: {
            usage_type: "MERCHANT",
            experience_context: { vault_instruction: "ON_PAYER_APPROVAL" },
          },
        },
      },
    });
    expect(created.status()).toBe(201);
    const id = String((await created.json()).id);

    await page.goto(`/approve?token=${id}`);
    await clickUntil(page, "Save payment method", async () => {
      await expect(page.getByText("Payment method approved")).toBeVisible({
        timeout: 2_000,
      });
    });
    await expect(
      page.getByText(
        /Your server can now exchange the setup token.*the setup token's return_url/,
      ),
    ).toBeVisible();

    const get = await request.get(`${MOCK}/v3/vault/setup-tokens/${id}`, {
      headers,
    });
    expect(await get.json()).toMatchObject({ status: "APPROVED" });

    await page.reload();
    await expect(page.getByText(/Already approved/)).toBeVisible();
  });

  test("an SDK shim link opened by hand, with no window to tell, follows return_url like any other", async ({
    page,
    request,
    baseURL,
  }) => {
    const { id } = await pendingOrder(request, {
      return_url: `${baseURL}/dashboard/payments?e2e=return`,
    });
    const query = new URLSearchParams({
      token: id,
      [SDK_SHIM_PARAMS.shim]: SDK_SHIM_ID,
      [SDK_SHIM_PARAMS.openerOrigin]: "http://localhost:8080",
    });

    await page.goto(`/approve?${query}`);
    // The hint and the redirect key on the same fact: no opener, no shim.
    await expect(
      page.getByText("Approving redirects to this order's return_url"),
    ).toBeVisible();
    await clickUntil(page, "Approve payment", async () => {
      await page.waitForURL(/e2e=return/, { timeout: 2_000 });
    });
    const landed = new URL(page.url());
    expect(landed.searchParams.get("token")).toBe(id);
    expect(landed.searchParams.get("PayerID")).toBe("MOCKPAYER123");
  });

  test("a subscription's Approve follows return_url with subscription_id, ba_token and token, and no PayerID", async ({
    page,
    request,
    baseURL,
  }) => {
    const { id } = await createSubscription(request, {
      email: "return-query@test.example.com",
      applicationContext: {
        return_url: `${baseURL}/dashboard/payments?e2e=sub-return`,
        cancel_url: `${baseURL}/dashboard/payments?e2e=sub-cancel`,
      },
    });

    await page.goto(`/approve?token=${id}`);
    await clickUntil(page, "Approve subscription", async () => {
      await page.waitForURL(/e2e=sub-return/, { timeout: 2_000 });
    });
    const landed = new URL(page.url());
    expect(landed.searchParams.get("subscription_id")).toBe(id);
    expect(landed.searchParams.get("ba_token")).toMatch(/^BA-/);
    expect(landed.searchParams.get("token")).toMatch(/^EC-/);
    expect(landed.searchParams.has("PayerID")).toBe(false);
  });

  test("a subscription's Cancel follows cancel_url with the same three parameters", async ({
    page,
    request,
    baseURL,
  }) => {
    const { id } = await createSubscription(request, {
      email: "cancel-query@test.example.com",
      applicationContext: {
        return_url: `${baseURL}/dashboard/payments?e2e=sub-return`,
        cancel_url: `${baseURL}/dashboard/payments?e2e=sub-cancel`,
      },
    });

    await page.goto(`/approve?token=${id}`);
    await clickUntil(page, "Cancel and return", async () => {
      await page.waitForURL(/e2e=sub-cancel/, { timeout: 2_000 });
    });
    const landed = new URL(page.url());
    expect(landed.searchParams.get("subscription_id")).toBe(id);
    expect(landed.searchParams.get("ba_token")).toMatch(/^BA-/);
    expect(landed.searchParams.get("token")).toMatch(/^EC-/);
    expect(landed.searchParams.has("PayerID")).toBe(false);

    const get = await request.get(`${MOCK}/v1/billing/subscriptions/${id}`, {
      headers: await authed(request),
    });
    expect(((await get.json()) as { status: string }).status).toBe(
      "APPROVAL_PENDING",
    );
  });

  test("a Test Lab subscription returning to PayPal Emulator's own /approve shows it already approved", async ({
    page,
  }) => {
    // The Test Lab sends PayPal Emulator's own /approve as return_url
    // (lib/env.ts getApprovalReturnUrls). The standalone page follows it,
    // and the return carries PayPal's subscription query, where token is a
    // placeholder EC token: the page must find the subscription by
    // subscription_id rather than look up an order called EC-….
    await page.goto("/dashboard/sandbox?tab=subscriptions");
    await page
      .getByLabel("Subscriber email")
      .fill("test-lab-return@personal.example.com");
    await page
      .getByRole("button", { name: "POST /v1/billing/subscriptions" })
      .click();
    const link = page
      .getByRole("region", { name: "Response" })
      .getByRole("link", { name: /^I-/ });
    await expect(link).toBeVisible();
    // The link reads "I-… →": the id is the part before the arrow.
    const id = (await link.textContent())?.match(/I-[A-Z0-9]+/)?.[0] ?? "";
    expect(id).toMatch(/^I-/);

    await page.goto(`/approve?token=${id}`);
    await clickUntil(page, "Approve subscription", async () => {
      await page.waitForURL(/subscription_id=/, { timeout: 2_000 });
    });
    const landed = new URL(page.url());
    expect(landed.pathname).toBe("/approve");
    expect(landed.searchParams.get("subscription_id")).toBe(id);
    await expect(
      page.getByText("Already approved: this subscription is active."),
    ).toBeVisible();
  });
});
