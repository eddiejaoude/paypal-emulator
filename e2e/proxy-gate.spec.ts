import { test, expect } from "@playwright/test";

/**
 * The host gate (proxy.ts) plus the webhook route's fail-closed rule — the
 * two layers that keep the public tunnel from exposing anything but genuine
 * webhook deliveries.
 */

const TUNNEL_HOST = "e2e-test.trycloudflare.com";

test.describe("Tunnel host gate", () => {
  test("tunnel-origin page requests get an empty 404", async ({ request }) => {
    const res = await request.get("/dashboard", {
      headers: { host: TUNNEL_HOST },
      maxRedirects: 0,
    });
    expect(res.status()).toBe(404);
    expect(await res.text()).toBe("");
  });

  test("tunnel-origin emulator requests are blocked", async ({ request }) => {
    const res = await request.post("/api/mock/v1/oauth2/token", {
      headers: { host: TUNNEL_HOST },
      form: { grant_type: "client_credentials" },
    });
    expect(res.status()).toBe(404);
    expect(await res.text()).toBe("");
  });

  test("spoofed localhost-prefix hosts don't bypass the gate", async ({
    request,
  }) => {
    const res = await request.get("/dashboard", {
      headers: { host: "localhost.evil.example.com" },
      maxRedirects: 0,
    });
    expect(res.status()).toBe(404);
  });

  test("tunnel-origin webhook deliveries are refused while no webhook is registered", async ({
    request,
  }) => {
    // The proxy allows POST /api/webhooks/paypal through — the route itself
    // must fail closed when Studio never registered a tunnel webhook.
    const res = await request.post("/api/webhooks/paypal", {
      headers: {
        host: TUNNEL_HOST,
        "paypal-transmission-id": `e2e-forged-${Date.now()}`,
      },
      data: { event_type: "BILLING.SUBSCRIPTION.ACTIVATED", resource: {} },
    });
    expect(res.status()).toBe(404);
  });

  test("local requests pass through untouched", async ({ request }) => {
    const res = await request.get("/dashboard");
    expect(res.ok()).toBe(true);
  });
});
