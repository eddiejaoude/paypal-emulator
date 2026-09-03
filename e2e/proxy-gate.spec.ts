import { test, expect } from "./support/coverage-fixture";
import { authed } from "./support/api";

/**
 * The host gate (proxy.ts), the webhook route's fail-closed rule, and the
 * Origin gate on Studio's unauthenticated POST surfaces — the layers that
 * keep the public tunnel, and any web page the developer happens to visit,
 * from driving Studio.
 */

const TUNNEL_HOST = "e2e-test.trycloudflare.com";

/** A page the developer visited. Browsers attach this to every send. */
const DRIVE_BY_ORIGIN = "http://drive-by.example.com";

const ORDER_BODY = {
  intent: "CAPTURE",
  purchase_units: [{ amount: { currency_code: "USD", value: "13.00" } }],
};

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

/**
 * CORS gates whether a page may READ a response, not whether it may SEND the
 * request: a cross-origin `fetch(url, { method: "POST", mode: "no-cors" })`
 * arrives and executes. These are the routes that would otherwise let a
 * drive-by page create orders, fire Studio-signed webhooks, and push payloads
 * at the developer's own handler.
 */
test.describe("Cross-origin drive-by guard", () => {
  test("the emulator refuses a POST carrying a non-loopback Origin", async ({
    request,
  }) => {
    const res = await request.post("/api/mock/v2/checkout/orders", {
      headers: { ...(await authed(request)), origin: DRIVE_BY_ORIGIN },
      data: ORDER_BODY,
    });
    expect(res.status()).toBe(403);
    const body = (await res.json()) as { name: string };
    expect(body.name).toBe("STUDIO_FORBIDDEN_ORIGIN");
  });

  test("the recording proxy refuses a POST carrying a non-loopback Origin", async ({
    request,
  }) => {
    const res = await request.post("/api/paypal/v2/checkout/orders", {
      headers: { ...(await authed(request)), origin: DRIVE_BY_ORIGIN },
      data: ORDER_BODY,
    });
    expect(res.status()).toBe(403);
    const body = (await res.json()) as { name: string };
    expect(body.name).toBe("STUDIO_FORBIDDEN_ORIGIN");
  });

  test("the webhook route refuses a delivery carrying a non-loopback Origin", async ({
    request,
  }) => {
    const res = await request.post("/api/webhooks/paypal", {
      headers: {
        origin: DRIVE_BY_ORIGIN,
        "paypal-transmission-id": `e2e-drive-by-${Date.now()}`,
      },
      data: { event_type: "PAYMENT.CAPTURE.COMPLETED", resource: {} },
    });
    expect(res.status()).toBe(403);
  });

  test("the webhook retry and re-verify methods refuse it too", async ({
    request,
  }) => {
    // A retry re-sends a stored payload to STUDIO_FORWARD_URL, so it is the
    // most valuable of the three to a drive-by page.
    for (const method of ["put", "patch"] as const) {
      const res = await request[method]("/api/webhooks/paypal", {
        headers: { origin: DRIVE_BY_ORIGIN },
        data: { eventId: "any" },
      });
      expect(res.status()).toBe(403);
    }
  });

  test("a server-side client sending no Origin still works", async ({
    request,
  }) => {
    // PayPal's SDKs, curl and Studio's own client send no Origin — the gate
    // must cost them nothing.
    const emulator = await request.post("/api/mock/v2/checkout/orders", {
      headers: await authed(request),
      data: ORDER_BODY,
    });
    expect(emulator.status()).toBe(201);

    const proxied = await request.post("/api/paypal/v2/checkout/orders", {
      headers: await authed(request),
      data: ORDER_BODY,
    });
    expect(proxied.status()).toBe(201);

    const delivery = await request.post("/api/webhooks/paypal", {
      headers: { "paypal-transmission-id": `e2e-no-origin-${Date.now()}` },
      data: { event_type: "PAYMENT.CAPTURE.COMPLETED", resource: {} },
    });
    expect(delivery.status()).toBe(200);
  });

  test("Studio's own dashboard origin still works", async ({
    request,
    baseURL,
  }) => {
    const res = await request.post("/api/mock/v2/checkout/orders", {
      headers: { ...(await authed(request)), origin: baseURL as string },
      data: ORDER_BODY,
    });
    expect(res.status()).toBe(201);
  });

  test("any loopback origin passes, whatever its port", async ({ request }) => {
    // The allowlist is fixed on the HOSTNAME, not compared against the
    // request's own Host header — a DNS-rebinding page controls both, so a
    // "do they match?" check would wave it through.
    const res = await request.post("/api/mock/v2/checkout/orders", {
      headers: { ...(await authed(request)), origin: "http://127.0.0.1:5173" },
      data: ORDER_BODY,
    });
    expect(res.status()).toBe(201);
  });

  test("a localhost-prefixed origin does not pass", async ({ request }) => {
    const res = await request.post("/api/mock/v2/checkout/orders", {
      headers: {
        ...(await authed(request)),
        origin: "http://localhost.evil.example.com",
      },
      data: ORDER_BODY,
    });
    expect(res.status()).toBe(403);
  });

  test("an opaque `Origin: null` does not pass", async ({ request }) => {
    // Browsers send the literal string "null" from sandboxed iframes,
    // file:// pages and some redirect chains. It is not parseable as a URL,
    // so the gate's fail-closed branch is what refuses it — locked here so a
    // future "be lenient about unparseable Origins" tweak cannot open it.
    const res = await request.post("/api/mock/v2/checkout/orders", {
      headers: { ...(await authed(request)), origin: "null" },
      data: ORDER_BODY,
    });
    expect(res.status()).toBe(403);
    const body = (await res.json()) as { name: string };
    expect(body.name).toBe("STUDIO_FORBIDDEN_ORIGIN");
  });
});
