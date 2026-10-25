import { createHash, createHmac } from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { SINK_URL } from "./support/ports";
import { at } from "@/tests/support/at";

/**
 * The development-only bypass, switched on for real.
 *
 * This spec runs against a PayPal Emulator server started with
 * PAYPAL_EMULATOR_FORWARD_UNVERIFIED=true (see playwright.config.ts). It proves two
 * things that only matter together: the escape hatch works, and it is
 * impossible to leave running unnoticed — every surface says so, and the
 * forwarded request itself carries a marker the handler can refuse on.
 */

const ROUTE = "/api/webhooks/paypal";
const SIGNING_KEY = "paypal-emulator-offline-signing-key";

function sign(id: string, time: string, rawBody: string): string {
  const bodyHash = createHash("sha256").update(rawBody).digest("hex");
  return createHmac("sha256", SIGNING_KEY)
    .update(`${id}|${time}|${bodyHash}`)
    .digest("hex");
}

function envelope(id: string) {
  return {
    id,
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    resource_type: "capture",
    resource: { id: `CAP-${id}`, status: "COMPLETED" },
  };
}

/** Deliver a payload whose signature does NOT match — a forgery. */
async function deliverForged(request: APIRequestContext, id: string) {
  const time = new Date().toISOString();
  return request.post(ROUTE, {
    headers: {
      "content-type": "application/json",
      "paypal-transmission-id": id,
      "paypal-transmission-time": time,
      "paypal-auth-algo": "SHA256withRSA",
      "paypal-transmission-sig": sign(id, time, "{}"),
    },
    data: JSON.stringify(envelope(id)),
  });
}

interface SinkDelivery {
  headers: Record<string, string>;
  body: string;
}

async function sinkDeliveries(
  request: APIRequestContext,
  id: string,
): Promise<SinkDelivery[]> {
  const res = await request.get(`${SINK_URL}/_received`);
  const all = (await res.json()) as SinkDelivery[];
  return all.filter((d) => d.headers["paypal-transmission-id"] === id);
}

/**
 * Wait for the sink's inbox to settle on a count. These deliveries arrive on
 * loopback, whose forward is queued rather than awaited because nothing
 * redelivers a loopback delivery (queueForwardStored in
 * lib/webhook-ingest.ts), so arrivals are asserted by polling.
 */
function expectSinkDeliveries(request: APIRequestContext, id: string) {
  return expect.poll(async () => (await sinkDeliveries(request, id)).length, {
    timeout: 10_000,
  });
}

/**
 * Offline PayPal Emulator seeds its sample dataset on the first dashboard render, and
 * that seed RESETS the event store. Touch the dashboard once before any
 * delivery so the seed is done — otherwise a delivery stored before it would
 * be wiped, and this suite would be testing the seeder, not the policy.
 */
test.beforeAll(async ({ request }) => {
  const res = await request.get("/dashboard");
  expect(res.ok()).toBe(true);
});

test.describe("PAYPAL_EMULATOR_FORWARD_UNVERIFIED bypass", () => {
  test("forwards a delivery that failed verification, marked as an override", async ({
    request,
  }) => {
    const id = `WH-MOCK-bypass-${Date.now()}`;
    const res = await deliverForged(request, id);
    expect(res.status()).toBe(200);

    const body = (await res.json()) as {
      verification: string;
      forwarding: boolean;
      blocked?: boolean;
      overridden?: boolean;
    };
    // The verdict does not soften just because the delivery went out.
    expect(body.verification).toBe("failed");
    expect(body.blocked).toBe(false);
    expect(body.overridden).toBe(true);
    expect(body.forwarding).toBe(true);

    await expectSinkDeliveries(request, id).toBe(1);
    const delivered = await sinkDeliveries(request, id);
    expect(
      at(delivered, 0).headers["x-paypal-emulator-signature-verification"],
    ).toBe("failed");
    // The handler can still refuse it on its own terms.
    expect(at(delivered, 0).headers["x-paypal-emulator-forward-override"]).toBe(
      "signature-failed",
    );
  });

  test("the feed says the delivery was relayed despite failing, not delivered cleanly", async ({
    request,
    page,
  }) => {
    const id = `WH-MOCK-bypass-ui-${Date.now()}`;
    await deliverForged(request, id);

    await page.goto(`/dashboard/webhooks?event=${encodeURIComponent(id)}`);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("forward-rejection")).toContainText(
      "Forwarded despite failing verification",
    );
    await expect(
      dialog.getByText(/PAYPAL_EMULATOR_FORWARD_UNVERIFIED=true/),
    ).toBeVisible();
    await page.keyboard.press("Escape");
  });

  test("the bypass is announced on the Webhooks page and in the header", async ({
    page,
  }) => {
    await page.goto("/dashboard/webhooks");
    const banner = page.getByTestId("unverified-forward-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(
      "PAYPAL_EMULATOR_FORWARD_UNVERIFIED=true",
    );

    // The header chip polls on mount — it must warn on every page, not just
    // this one.
    await expect(
      page.getByRole("link", { name: /Forwarding unverified/ }),
    ).toBeVisible();
  });

  test("the health check reports the policy as bypassed", async ({ page }) => {
    await page.goto("/dashboard/health");
    await expect(
      page.getByText(/Webhook forward policy: BYPASSED/),
    ).toBeVisible();
    await expect(page.getByText(/Development only/)).toBeVisible();
  });

  test("retry is allowed while the bypass is on", async ({ request }) => {
    const id = `WH-MOCK-bypass-retry-${Date.now()}`;
    await deliverForged(request, id);

    const retry = await request.put(ROUTE, { data: { eventId: id } });
    expect(retry.status()).toBe(200);
    expect(((await retry.json()) as { ok: boolean }).ok).toBe(true);
    // Initial delivery + retry.
    await expectSinkDeliveries(request, id).toBe(2);
  });

  test("replay protection is unaffected by the bypass", async ({ request }) => {
    const id = `WH-MOCK-bypass-replay-${Date.now()}`;
    await deliverForged(request, id);
    const replay = await deliverForged(request, id);
    expect(((await replay.json()) as { duplicate?: boolean }).duplicate).toBe(
      true,
    );
    // The replay was not forwarded a second time.
    await expectSinkDeliveries(request, id).toBe(1);
  });
});
