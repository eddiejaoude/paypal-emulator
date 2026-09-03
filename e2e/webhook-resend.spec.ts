import { createHash, createHmac } from "node:crypto";
import { type APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { SINK_PORT, SINK_URL } from "./support/ports";

/**
 * The enabled half of the webhook drawer's retry (#73 §2.7.1), the simulator's
 * delivery path, and the forward-target health verdict — all three claims
 * about what reaches the developer's app, so all three are asserted at the
 * far end.
 *
 * Existing specs prove Retry is DISABLED on a blocked delivery. What was
 * never proven is the opposite: that clicking it on a forwardable delivery
 * sends the payload once — not zero times (a dead button), and not twice (a
 * double-fire the developer's handler would have to be idempotent about).
 *
 * Runs on the forwarding server (project "forward").
 *
 * @action sandboxFireMockWebhook
 * @action getWebhookEventDetail
 */

const ROUTE = "/api/webhooks/paypal";
const SIGNING_KEY = "paypal-studio-offline-signing-key";

/** Studio's documented offline scheme, reimplemented the way a user would. */
function sign(
  transmissionId: string,
  transmissionTime: string,
  rawBody: string,
): string {
  const bodyHash = createHash("sha256").update(rawBody).digest("hex");
  return createHmac("sha256", SIGNING_KEY)
    .update(`${transmissionId}|${transmissionTime}|${bodyHash}`)
    .digest("hex");
}

interface SinkDelivery {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** The sink's whole inbox — never reset, so specs filter for their own. */
async function inbox(request: APIRequestContext): Promise<SinkDelivery[]> {
  const res = await request.get(`${SINK_URL}/_received`);
  expect(res.ok()).toBe(true);
  return (await res.json()) as SinkDelivery[];
}

async function deliveriesFor(
  request: APIRequestContext,
  transmissionId: string,
): Promise<SinkDelivery[]> {
  return (await inbox(request)).filter(
    (d) => d.headers["paypal-transmission-id"] === transmissionId,
  );
}

// Offline Studio seeds its sample dataset on the first dashboard render, and
// that seed RESETS the event store — so touch the dashboard before storing
// anything of our own.
test.beforeAll(async ({ request }) => {
  const res = await request.get("/dashboard");
  expect(res.ok()).toBe(true);
});

test.describe("Retry forward", () => {
  test("forwards the stored delivery exactly once per click", async ({
    page,
    request,
  }) => {
    const id = `WH-RESEND-${Date.now()}`;
    const body = {
      id,
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource_type: "capture",
      resource: {
        id: `CAP-${id}`,
        status: "COMPLETED",
        amount: { value: "12.00", currency_code: "USD" },
      },
    };
    const raw = JSON.stringify(body);
    const time = new Date().toISOString();
    const res = await request.post(ROUTE, {
      headers: {
        "content-type": "application/json",
        "paypal-transmission-id": id,
        "paypal-transmission-time": time,
        "paypal-auth-algo": "SHA256withRSA",
        "paypal-transmission-sig": sign(id, time, raw),
      },
      data: raw,
    });
    expect(res.status()).toBe(200);

    // The delivery itself is forwarded on receipt (Studio-signed passes the
    // policy). That is the baseline the retry has to move by exactly one.
    await expect
      .poll(async () => (await deliveriesFor(request, id)).length, {
        timeout: 10_000,
      })
      .toBe(1);

    await page.goto(`/dashboard/webhooks?event=${encodeURIComponent(id)}`);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();

    const retry = dialog.getByRole("button", { name: /Retry forward/ });
    await expect(retry).toBeEnabled();
    await retry.click();

    // The button reports the app's answer, not an optimistic label.
    await expect(
      dialog.getByRole("button", { name: "Forwarded!" }),
    ).toBeVisible({ timeout: 15_000 });

    await expect
      .poll(async () => (await deliveriesFor(request, id)).length, {
        timeout: 10_000,
      })
      .toBe(2);

    // ...and it stays at two: a retry that fired again on re-render, or a
    // queued duplicate, would show up here.
    await page.waitForTimeout(2_000);
    const settled = await deliveriesFor(request, id);
    expect(settled).toHaveLength(2);
    // The re-forward is the SAME payload, byte for byte — a re-serialised
    // body would break the developer's signature check.
    expect(settled[1].body).toBe(settled[0].body);
  });
});

test.describe("Webhook simulator", () => {
  test("Send mock event delivers to the configured forward URL", async ({
    page,
    request,
  }) => {
    const EVENT = "CUSTOMER.DISPUTE.UPDATED";
    const countFor = async () =>
      (await inbox(request)).filter((d) => d.body.includes(EVENT)).length;
    const before = await countFor();

    await page.goto("/dashboard/sandbox");
    await page.getByLabel("Event type").selectOption(EVENT);
    await page.getByRole("button", { name: "Send mock event" }).click();

    // The response viewer reports the app's answer, and the sink confirms it.
    await expect(page.getByText("Delivered to forward URL.")).toBeVisible({
      timeout: 15_000,
    });
    await expect.poll(countFor, { timeout: 10_000 }).toBe(before + 1);
  });
});

test.describe("/api/health/forward-target", () => {
  test("reports the configured target as reachable, with no bypass", async ({
    request,
  }) => {
    const res = await request.get("/api/health/forward-target");
    expect(res.status()).toBe(200);
    expect(await res.json()).toEqual({
      configured: true,
      url: `${SINK_URL}/hook`,
      // Host only — the nav renders this, and the path is not the nav's
      // business.
      host: `127.0.0.1:${SINK_PORT}`,
      reachable: true,
      // This server runs fail-closed; the bypass chip must stay off.
      unverifiedBypass: false,
    });
  });
});
