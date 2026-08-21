import { test, expect, type APIRequestContext } from "@playwright/test";

/**
 * The recording API proxy: /api/paypal forwards to the current target and
 * records everything on the API Requests page — with credentials redacted.
 */

const PROXY = "/api/paypal";

async function createOrderViaProxy(
  request: APIRequestContext,
  amount: string,
): Promise<string> {
  const res = await request.post(`${PROXY}/v2/checkout/orders`, {
    headers: { Authorization: "Bearer TEST-SECRET-TOKEN-12345" },
    data: {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: amount } }],
    },
  });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

test.describe("Recording API proxy", () => {
  test("forwards to the emulator and behaves identically", async ({
    request,
  }) => {
    // OAuth through the proxy
    const token = await request.post(`${PROXY}/v1/oauth2/token`, {
      form: { grant_type: "client_credentials" },
    });
    expect(token.status()).toBe(200);
    expect(((await token.json()) as { token_type: string }).token_type).toBe(
      "Bearer",
    );

    // Full create → approve → capture flow through the proxy
    const id = await createOrderViaProxy(request, "26.00");
    const approve = await request.get(`${PROXY}/approve?token=${id}`);
    expect(approve.status()).toBe(200);
    const capture = await request.post(
      `${PROXY}/v2/checkout/orders/${id}/capture`,
    );
    expect(capture.status()).toBe(201);
  });

  test("idempotency headers pass through the proxy", async ({ request }) => {
    const requestId = `e2e-proxy-idem-${Date.now()}`;
    const data = {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: "27.00" } }],
    };
    const first = await request.post(`${PROXY}/v2/checkout/orders`, {
      headers: { "PayPal-Request-Id": requestId },
      data,
    });
    const original = (await first.json()) as { id: string };

    const replay = await request.post(`${PROXY}/v2/checkout/orders`, {
      headers: { "PayPal-Request-Id": requestId },
      data,
    });
    expect(replay.headers()["x-studio-idempotent-replay"]).toBe("1");
    expect(((await replay.json()) as { id: string }).id).toBe(original.id);
  });

  test("requests are recorded with status, latency, debug_id — and redacted credentials", async ({
    page,
    request,
  }) => {
    // A failing call so a debug_id gets recorded (capture before approval)
    const id = await createOrderViaProxy(request, "28.00");
    const failed = await request.post(
      `${PROXY}/v2/checkout/orders/${id}/capture`,
      { headers: { Authorization: "Bearer TEST-SECRET-TOKEN-12345" } },
    );
    expect(failed.status()).toBe(422);

    await page.goto("/dashboard/requests");

    // The failed capture is the newest row: 422, with a debug id
    const row = page
      .locator("tbody tr")
      .filter({ hasText: `/v2/checkout/orders/${id}/capture` })
      .first();
    await expect(row.getByText("422")).toBeVisible();
    await expect(row.getByText(/mock-/)).toBeVisible();

    // Expand: redacted auth header, request path, and the PayPal error body
    await row.getByRole("button", { name: /Expand request POST/ }).click();
    await expect(page.getByText("Bearer ••••••••")).toBeVisible();
    await expect(page.getByText(/ORDER_NOT_APPROVED/).first()).toBeVisible();
    // The real token value must never appear anywhere on the page
    await expect(page.getByText(/TEST-SECRET-TOKEN-12345/)).toHaveCount(0);
  });

  test("failed requests get an inline plain-language explanation", async ({
    page,
    request,
  }) => {
    // Capture an unapproved order → PayPal's real 422 ORDER_NOT_APPROVED
    const id = await createOrderViaProxy(request, "31.00");
    const capture = await request.post(
      `${PROXY}/v2/checkout/orders/${id}/capture`,
      { headers: { Authorization: "Bearer TEST-SECRET-TOKEN-12345" } },
    );
    expect(capture.status()).toBe(422);

    await page.goto("/dashboard/requests");
    const row = page
      .locator("tbody tr")
      .filter({ hasText: `/v2/checkout/orders/${id}/capture` })
      .first();
    await row.getByRole("button", { name: /Expand request POST/ }).click();

    // The explainer decodes the error right under the response body
    await expect(page.getByText("What this error means")).toBeVisible();
    const panel = page
      .locator("section", { hasText: "What this error means" })
      .first();
    await expect(
      panel.getByText("ORDER_NOT_APPROVED", { exact: true }),
    ).toBeVisible();
    await expect(panel.getByText(/Likely cause:/)).toBeVisible();
    await expect(panel.getByText(/approve link/)).toBeVisible();
    await expect(
      panel.getByRole("link", { name: "PayPal docs →" }),
    ).toBeVisible();
  });

  test("the setup callout shows the one-URL config", async ({ page }) => {
    await page.goto("/dashboard/requests");
    await expect(
      page.getByText("PAYPAL_API_BASE=http://localhost:2999/api/paypal"),
    ).toBeVisible();
    await expect(page.getByText("the emulator", { exact: true })).toBeVisible();
  });
});
