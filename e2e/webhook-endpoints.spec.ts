import { test, expect } from "./support/coverage-fixture";
import { MOCK, authed } from "./support/api";
import { at } from "@/tests/support/at";

/**
 * Webhook endpoint management — the emulator's Webhooks v1 CRUD surface,
 * PayPal Emulator's inline create form, and editing a registered endpoint's
 * subscription in place (#49).
 *
 * @action createWebhookEndpoint
 * @action deleteWebhookEndpoint
 * @action updateWebhookEndpointEvents
 */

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
    expect(at(created.event_types, 0).name).toBe("PAYMENT.CAPTURE.COMPLETED");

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

  test("PayPal Emulator's New endpoint form registers and lists the endpoint", async ({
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

  /**
   * Before #49, changing which events an endpoint receives meant deleting it
   * and registering a new one — which mints a NEW webhook id, and the id is
   * what every stored delivery and every verify-webhook-signature call refers
   * to. PATCH keeps it: same id, one fewer subscription, after a reload.
   */
  test("editing an endpoint's events keeps its id (PATCH, not re-create)", async ({
    page,
  }) => {
    const ENDPOINT_URL = "https://edit-events.example.com/api/webhooks/paypal";
    const DROPPED_EVENT = "PAYMENT.CAPTURE.COMPLETED";

    await page.goto("/dashboard/webhooks");
    await page.getByRole("button", { name: "New endpoint" }).click();
    await page.getByLabel("New endpoint URL").fill(ENDPOINT_URL);
    await page.getByRole("button", { name: "Create", exact: true }).click();

    const cards = page
      .locator("[data-endpoint-id]")
      .filter({ hasText: ENDPOINT_URL });
    await expect(cards).toHaveCount(1, { timeout: 15_000 });
    const id = await cards.first().getAttribute("data-endpoint-id");
    expect(id).toMatch(/^WH-MOCK-EP-/);

    const card = page.locator(`[data-endpoint-id="${id}"]`);
    await expect(card.getByText(DROPPED_EVENT, { exact: true })).toBeVisible();

    await card.getByRole("button", { name: /^Edit events for / }).click();
    await card.getByRole("checkbox", { name: DROPPED_EVENT }).uncheck();
    await card.getByRole("button", { name: /^Save \d+ events$/ }).click();

    // The editor closes only after the PATCH has answered, so waiting for the
    // chip view to come back is what keeps the reload below from cancelling
    // the Server Action mid-flight.
    await expect(
      card.getByRole("button", { name: /^Edit events for / }),
    ).toBeVisible({ timeout: 30_000 });

    // Reloaded, so this is the emulator's state and not the page's memory of
    // the click.
    await page.reload();
    const after = page.locator(`[data-endpoint-id="${id}"]`);
    await expect(after).toHaveCount(1);
    await expect(after.getByText(DROPPED_EVENT, { exact: true })).toHaveCount(
      0,
    );
    // The rest of the subscription survived: an "edit" that emptied the list
    // would also satisfy the assertion above.
    await expect(
      after.getByText("CHECKOUT.ORDER.APPROVED", { exact: true }),
    ).toBeVisible();

    await after
      .getByRole("button", { name: /^Delete webhook endpoint/ })
      .click();
    await page.getByRole("button", { name: "Yes, delete endpoint" }).click();
    await expect(page.locator(`[data-endpoint-id="${id}"]`)).toHaveCount(0, {
      timeout: 15_000,
    });
  });

  test("the emulator refuses a webhook patch the way sandbox does", async ({
    request,
  }) => {
    const create = await request.post(`${MOCK}/v1/notifications/webhooks`, {
      headers: await authed(request),
      data: {
        url: "https://patch-refusal.example.com/hooks",
        event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }],
      },
    });
    const { id } = (await create.json()) as { id: string };

    // Sandbox's answers, measured credentialed for #692: a pointer the
    // endpoint does not have cannot be applied, and an id is read, never
    // written, so replacing it alone changes nothing. Both wear the legacy
    // v1 envelope, whose code is the `name` and whose `details[]` is empty.
    const unknownPath = await request.patch(
      `${MOCK}/v1/notifications/webhooks/${id}`,
      {
        headers: await authed(request),
        data: [{ op: "replace", path: "/nope", value: "x" }],
      },
    );
    expect(unknownPath.status()).toBe(400);
    expect(await unknownPath.json()).toMatchObject({
      name: "INVALID_WEBHOOK_PATCH_REQUEST",
      details: [],
    });

    const idOnly = await request.patch(
      `${MOCK}/v1/notifications/webhooks/${id}`,
      {
        headers: await authed(request),
        data: [{ op: "replace", path: "/id", value: "WH-SOMETHING-ELSE" }],
      },
    );
    expect(idOnly.status()).toBe(400);
    expect(await idOnly.json()).toMatchObject({
      name: "WEBHOOK_PATCH_REQUEST_NO_CHANGE",
      details: [],
    });

    const ok = await request.patch(`${MOCK}/v1/notifications/webhooks/${id}`, {
      headers: await authed(request),
      data: [
        {
          op: "replace",
          path: "/event_types",
          value: [{ name: "CHECKOUT.ORDER.APPROVED" }],
        },
      ],
    });
    expect(ok.status()).toBe(200);
    const updated = (await ok.json()) as {
      id: string;
      event_types: Array<{ name: string }>;
    };
    expect(updated.id).toBe(id);
    // Each event type carries PayPal's own published description.
    expect(updated.event_types).toEqual([
      {
        name: "CHECKOUT.ORDER.APPROVED",
        description: "A buyer approved a checkout order",
      },
    ]);

    // A patch against an id that names nothing is a 404, as it is at PayPal.
    const missing = await request.patch(
      `${MOCK}/v1/notifications/webhooks/WH-NOT-A-THING`,
      {
        headers: await authed(request),
        data: [{ op: "replace", path: "/url", value: "https://x.example.com" }],
      },
    );
    expect(missing.status()).toBe(404);

    await request.delete(`${MOCK}/v1/notifications/webhooks/${id}`, {
      headers: await authed(request),
    });
  });
});
