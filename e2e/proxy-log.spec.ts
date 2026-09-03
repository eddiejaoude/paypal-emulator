import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { authed, mintToken } from "./support/api";

/**
 * The recording API proxy: /api/paypal forwards to the current target and
 * records everything on the API Requests page — with credentials redacted.
 *
 * The proxy forwards the Authorization header untouched, so the emulator
 * behind it enforces the same bearer check every other call gets: these tests
 * mint a real token and send it, exactly as an SDK pointed at the proxy would.
 */

const PROXY = "/api/paypal";

/** A well-formed Basic header for the token exchange — offline the pair is not
 *  checked, only that both halves are present, like a real exchange. */
const BASIC = Buffer.from("e2e-proxy-client:e2e-proxy-secret").toString(
  "base64",
);

async function createOrderViaProxy(
  request: APIRequestContext,
  amount: string,
): Promise<string> {
  const res = await request.post(`${PROXY}/v2/checkout/orders`, {
    headers: await authed(request),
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
    // OAuth through the proxy — the Basic header is forwarded to the emulator
    const token = await request.post(`${PROXY}/v1/oauth2/token`, {
      headers: { Authorization: `Basic ${BASIC}` },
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
      { headers: await authed(request) },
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
      headers: { ...(await authed(request)), "PayPal-Request-Id": requestId },
      data,
    });
    const original = (await first.json()) as { id: string };

    const replay = await request.post(`${PROXY}/v2/checkout/orders`, {
      headers: { ...(await authed(request)), "PayPal-Request-Id": requestId },
      data,
    });
    expect(replay.headers()["x-studio-idempotent-replay"]).toBe("1");
    expect(((await replay.json()) as { id: string }).id).toBe(original.id);
  });

  test("requests are recorded with status, latency, debug_id — and redacted credentials", async ({
    page,
    request,
  }) => {
    // The real bearer the SDK would send: valid, so the call passes auth and
    // reaches the business rule — and, being real, is exactly what must never
    // survive into the log.
    const token = await mintToken(request);

    // A failing call so a debug_id gets recorded (capture before approval)
    const id = await createOrderViaProxy(request, "28.00");
    const failed = await request.post(
      `${PROXY}/v2/checkout/orders/${id}/capture`,
      { headers: { Authorization: `Bearer ${token}` } },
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
    await expect(page.getByText(token)).toHaveCount(0);
  });

  test("a token exchange is recorded with the minted token masked", async ({
    page,
    request,
  }) => {
    const res = await request.post(`${PROXY}/v1/oauth2/token?e2e-mask=1`, {
      headers: { Authorization: `Basic ${BASIC}` },
      form: {
        grant_type: "client_credentials",
        client_secret: "E2E-CLIENT-SECRET-98765",
      },
    });
    expect(res.status()).toBe(200);

    // The caller still gets the real credential — the proxy is transparent.
    const token = ((await res.json()) as { access_token: string }).access_token;
    expect(token).toMatch(/OFFLINE-/);

    await page.goto("/dashboard/requests");
    const row = page
      .locator("tbody tr")
      .filter({ hasText: "/v1/oauth2/token?e2e-mask=1" })
      .first();
    await row.getByRole("button", { name: /Expand request POST/ }).click();

    // What is worth seeing survives; the credentials do not — anywhere.
    await expect(page.getByText(/"token_type": "Bearer"/)).toBeVisible();
    await expect(page.getByText(/"expires_in": 32400/)).toBeVisible();
    await expect(page.getByText(token)).toHaveCount(0);
    await expect(page.getByText("E2E-CLIENT-SECRET-98765")).toHaveCount(0);
    await expect(
      page.getByText("grant_type=client_credentials&client_secret=••••••••"),
    ).toBeVisible();
  });

  test("a request body over the proxy's limit is refused with 413", async ({
    page,
    request,
  }) => {
    const res = await request.post(`${PROXY}/v2/checkout/orders?e2e-big=1`, {
      headers: { "content-type": "application/json" },
      data: "x".repeat(2 * 1024 * 1024),
    });

    expect(res.status()).toBe(413);
    expect(((await res.json()) as { name: string }).name).toBe(
      "STUDIO_PAYLOAD_TOO_LARGE",
    );

    // Refused, but still recorded — the Requests page is where a developer
    // finds out why their call never reached PayPal.
    await page.goto("/dashboard/requests");
    const row = page
      .locator("tbody tr")
      .filter({ hasText: "/v2/checkout/orders?e2e-big=1" })
      .first();
    await expect(row.getByText("413")).toBeVisible();
  });

  test("failed requests get an inline plain-language explanation", async ({
    page,
    request,
  }) => {
    // Capture an unapproved order → PayPal's real 422 ORDER_NOT_APPROVED
    const id = await createOrderViaProxy(request, "31.00");
    const capture = await request.post(
      `${PROXY}/v2/checkout/orders/${id}/capture`,
      { headers: await authed(request) },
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
