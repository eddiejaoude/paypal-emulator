import { test, expect } from "./support/coverage-fixture";
import { authed } from "./support/api";

/**
 * Webhook endpoint management — the emulator's Webhooks v1 CRUD surface and
 * Studio's inline create form.
 *
 * @action createWebhookEndpoint
 * @action deleteWebhookEndpoint
 */

const MOCK = "/api/mock";

test.describe("Webhook endpoint management", () => {
  test("emulator serves create / list / delete like the real API", async ({
    request,
  }) => {
    const create = await request.post(`${MOCK}/v1/notifications/webhooks`, {
      headers: await authed(request),
      data: {
        url: "https://api-created.example.com/hooks",
        event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }],
      },
    });
    expect(create.status()).toBe(201);
    const created = (await create.json()) as {
      id: string;
      url: string;
      event_types: Array<{ name: string }>;
    };
    expect(created.id).toMatch(/^WH-MOCK-EP-/);
    expect(created.event_types[0].name).toBe("PAYMENT.CAPTURE.COMPLETED");

    const list = await request.get(`${MOCK}/v1/notifications/webhooks`, {
      headers: await authed(request),
    });
    expect(list.status()).toBe(200);
    const { webhooks } = (await list.json()) as {
      webhooks: Array<{ id: string }>;
    };
    expect(webhooks.some((w) => w.id === created.id)).toBe(true);

    const del = await request.delete(
      `${MOCK}/v1/notifications/webhooks/${created.id}`,
      { headers: await authed(request) },
    );
    expect(del.status()).toBe(204);
    const delAgain = await request.delete(
      `${MOCK}/v1/notifications/webhooks/${created.id}`,
      { headers: await authed(request) },
    );
    expect(delAgain.status()).toBe(404);

    // Invalid URLs are rejected up front
    const bad = await request.post(`${MOCK}/v1/notifications/webhooks`, {
      headers: await authed(request),
      data: { url: "javascript:alert(1)" },
    });
    expect(bad.status()).toBe(400);
  });

  test("Studio's New endpoint form registers and lists the endpoint", async ({
    page,
  }) => {
    await page.goto("/dashboard/webhooks");

    await page.getByRole("button", { name: "New endpoint" }).click();
    const urlInput = page.getByLabel("New endpoint URL");
    await urlInput.fill("https://ui-created.example.com/paypal/hooks");
    await page.getByRole("button", { name: "Create", exact: true }).click();

    await expect(
      page.getByText("https://ui-created.example.com/paypal/hooks"),
    ).toBeVisible();

    // The new endpoint is deletable through the existing confirm flow
    await page
      .getByRole("button", {
        name: /Delete webhook endpoint https:\/\/ui-created\.example\.com/,
      })
      .click();
    await page.getByRole("button", { name: "Yes, delete endpoint" }).click();
    await expect(
      page.getByText("https://ui-created.example.com/paypal/hooks"),
    ).not.toBeVisible();
  });
});
