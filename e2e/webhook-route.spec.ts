import { test, expect } from "./support/coverage-fixture";

/**
 * The tunnel-facing webhook route: storage, dedupe by PayPal event id,
 * body-size cap, and the UI-driven retry endpoint's validation.
 */

const ROUTE = "/api/webhooks/paypal";

function eventBody(id: string, eventType = "PAYMENT.CAPTURE.COMPLETED") {
  return {
    id,
    event_type: eventType,
    resource_type: "capture",
    resource: {
      id: `CAP-E2E-${id}`,
      status: "COMPLETED",
      amount: { value: "10.00", currency_code: "USD" },
    },
  };
}

test.describe("Webhook receive route", () => {
  test("stores a local delivery and acknowledges it", async ({ request }) => {
    const transmissionId = `e2e-tx-${Date.now()}`;
    const res = await request.post(ROUTE, {
      headers: { "paypal-transmission-id": transmissionId },
      data: eventBody(transmissionId),
    });
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { received: boolean };
    expect(body.received).toBe(true);
  });

  test("replayed transmission ids are acknowledged but not re-stored", async ({
    request,
  }) => {
    const transmissionId = `e2e-replay-${Date.now()}`;
    const first = await request.post(ROUTE, {
      headers: { "paypal-transmission-id": transmissionId },
      data: eventBody(transmissionId),
    });
    expect(((await first.json()) as { duplicate?: boolean }).duplicate).toBe(
      undefined,
    );

    const replay = await request.post(ROUTE, {
      headers: { "paypal-transmission-id": transmissionId },
      data: eventBody(transmissionId),
    });
    expect(replay.status()).toBe(200);
    const replayBody = (await replay.json()) as { duplicate?: boolean };
    expect(replayBody.duplicate).toBe(true);
  });

  test("a redelivery under a NEW transmission id is deduped by event id", async ({
    request,
    page,
  }) => {
    // PayPal re-signs every attempt, so a redelivery carries its own
    // transmission id — the row's primary key cannot recognise it. The event
    // id in the BODY is the identity that survives, and it is a UNIQUE index,
    // so the second attempt is acknowledged and stored nowhere.
    const eventId = `e2e-event-${Date.now()}`;
    const first = await request.post(ROUTE, {
      headers: { "paypal-transmission-id": `tx-1-${eventId}` },
      data: eventBody(eventId),
    });
    expect(first.status()).toBe(200);
    expect(((await first.json()) as { duplicate?: boolean }).duplicate).toBe(
      undefined,
    );

    const redelivery = await request.post(ROUTE, {
      headers: { "paypal-transmission-id": `tx-2-${eventId}` },
      data: eventBody(eventId),
    });
    expect(redelivery.status()).toBe(200);
    expect(
      ((await redelivery.json()) as { duplicate?: boolean }).duplicate,
    ).toBe(true);

    // One stored row, under the FIRST attempt's id: the redelivery left no
    // trace, so nothing downstream can forward or process it a second time.
    await page.goto(
      `/dashboard/webhooks?event=${encodeURIComponent(`tx-1-${eventId}`)}`,
    );
    await expect(page.getByRole("dialog")).toContainText(`CAP-E2E-${eventId}`);
    await page.keyboard.press("Escape");

    await page.goto(
      `/dashboard/webhooks?event=${encodeURIComponent(`tx-2-${eventId}`)}`,
    );
    await expect(
      page.getByText("This event could not be loaded", { exact: false }),
    ).toBeVisible();
  });

  test("stored events show up in the Webhooks feed with their payload", async ({
    request,
    page,
  }) => {
    const transmissionId = `e2e-ui-${Date.now()}`;
    await request.post(ROUTE, {
      headers: { "paypal-transmission-id": transmissionId },
      data: eventBody(transmissionId, "PAYMENT.CAPTURE.REFUNDED"),
    });

    await page.goto("/dashboard/webhooks");
    // #102: the feed row is a focusable row with an accessible name, not a
    // <tr role="button">.
    const row = page.getByRole("row", {
      name: new RegExp(transmissionId),
    });
    await expect(row).toBeVisible();

    // Drawer fetches the full payload on demand
    await row.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(`CAP-E2E-${transmissionId}`);
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
  });

  test("oversized bodies are rejected with 413", async ({ request }) => {
    const res = await request.post(ROUTE, {
      headers: {
        "paypal-transmission-id": `e2e-big-${Date.now()}`,
        "content-type": "application/json",
      },
      data: `{"event_type":"X","junk":"${"a".repeat(1_100_000)}"}`,
    });
    expect(res.status()).toBe(413);
  });

  test("retry endpoint validates its input", async ({ request }) => {
    const badJson = await request.put(ROUTE, {
      headers: { "content-type": "application/json" },
      data: "not json {",
    });
    expect(badJson.status()).toBe(400);

    const missingId = await request.put(ROUTE, { data: {} });
    expect(missingId.status()).toBe(400);

    const unknown = await request.put(ROUTE, {
      data: { eventId: "does-not-exist" },
    });
    expect(unknown.status()).toBe(404);
  });
});
