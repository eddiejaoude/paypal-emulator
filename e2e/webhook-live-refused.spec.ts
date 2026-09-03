import { createHash, createHmac } from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { SINK_URL } from "./support/ports";

/**
 * Live mode refuses the development bypass.
 *
 * The server for this project sets STUDIO_FORWARD_UNVERIFIED=true AND
 * PAYPAL_ENVIRONMENT=live. The flag must be ignored outright: forwarding
 * payloads Studio has judged forged is never a convenience worth having
 * anywhere near production money movement.
 *
 * It runs without credentials on purpose, so Studio is offline and this spec
 * can never reach production PayPal — while getEnvironment() still reads
 * "live", which is exactly the gate under test.
 */

const ROUTE = "/api/webhooks/paypal";
const SIGNING_KEY = "paypal-studio-offline-signing-key";

function sign(id: string, time: string, rawBody: string): string {
  const bodyHash = createHash("sha256").update(rawBody).digest("hex");
  return createHmac("sha256", SIGNING_KEY)
    .update(`${id}|${time}|${bodyHash}`)
    .digest("hex");
}

async function sinkDeliveries(request: APIRequestContext, id: string) {
  const res = await request.get(`${SINK_URL}/_received`);
  const all = (await res.json()) as Array<{ headers: Record<string, string> }>;
  return all.filter((d) => d.headers["paypal-transmission-id"] === id);
}

test.beforeAll(async ({ request }) => {
  // Let the offline seed run before any delivery (it resets sample rows).
  expect((await request.get("/dashboard")).ok()).toBe(true);
});

test.describe("STUDIO_FORWARD_UNVERIFIED in live mode", () => {
  test("does not forward a delivery that failed verification", async ({
    request,
  }) => {
    const id = `WH-MOCK-live-${Date.now()}`;
    const time = new Date().toISOString();
    const res = await request.post(ROUTE, {
      headers: {
        "content-type": "application/json",
        "paypal-transmission-id": id,
        "paypal-transmission-time": time,
        "paypal-transmission-sig": sign(id, time, "{}"), // signed over other bytes
        "paypal-auth-algo": "SHA256withRSA",
      },
      data: JSON.stringify({
        id,
        event_type: "PAYMENT.CAPTURE.COMPLETED",
        resource: { id: `CAP-${id}` },
      }),
    });
    expect(res.status()).toBe(200);

    const body = (await res.json()) as {
      verification: string;
      forwarding: boolean;
      blocked?: boolean;
      overridden?: boolean;
    };
    expect(body.verification).toBe("failed");
    expect(body.blocked).toBe(true);
    // No forward was even queued, so the sink check below cannot race one.
    expect(body.forwarding).toBe(false);
    expect(body.overridden).toBe(undefined);

    // The claim that matters, checked at the far end.
    expect(await sinkDeliveries(request, id)).toHaveLength(0);
  });

  test("retrying it is refused as well", async ({ request }) => {
    const id = `WH-MOCK-live-retry-${Date.now()}`;
    const time = new Date().toISOString();
    await request.post(ROUTE, {
      headers: {
        "content-type": "application/json",
        "paypal-transmission-id": id,
        "paypal-transmission-time": time,
        "paypal-transmission-sig": sign(id, time, "{}"),
        "paypal-auth-algo": "SHA256withRSA",
      },
      data: JSON.stringify({ id, event_type: "PAYMENT.CAPTURE.COMPLETED" }),
    });

    const retry = await request.put(ROUTE, { data: { eventId: id } });
    expect(retry.status()).toBe(403);
    expect(await sinkDeliveries(request, id)).toHaveLength(0);
  });

  test("the UI says the bypass was ignored, not that it is active", async ({
    page,
  }) => {
    await page.goto("/dashboard/webhooks");
    await expect(page.getByTestId("unverified-forward-refused")).toBeVisible();
    await expect(page.getByTestId("unverified-forward-banner")).toHaveCount(0);
    // The header chip must not advertise a bypass that is not in force.
    await expect(
      page.getByRole("link", { name: /Forwarding unverified/ }),
    ).toHaveCount(0);
  });
});
