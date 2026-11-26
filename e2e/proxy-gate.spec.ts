import type { APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { authed, capturedOrder } from "./support/api";

/**
 * The host gate (proxy.ts), the webhook route's fail-closed rule, and the
 * Origin gate on PayPal Emulator's unauthenticated POST surfaces — the layers that
 * keep the public tunnel, and any web page the developer happens to visit,
 * from driving PayPal Emulator.
 *
 * @route /api/paypal-emulator/activity/seen
 */

const TUNNEL_HOST = "e2e-test.trycloudflare.com";

/** A page the developer visited. Browsers attach this to every send. */
const DRIVE_BY_ORIGIN = "http://drive-by.example.com";

const ORDER_BODY = {
  intent: "CAPTURE",
  purchase_units: [{ amount: { currency_code: "USD", value: "13.00" } }],
};

/** The activity badge's count, read where the rail reads it. */
async function unseen(request: APIRequestContext): Promise<number> {
  const res = await request.get("/api/paypal-emulator/activity");
  expect(res.status()).toBe(200);
  const feed = (await res.json()) as { unseen: number };
  return feed.unseen;
}

/**
 * `unseen`, once it has stopped climbing on its own.
 *
 * The emulator emits its webhooks fire-and-forget (lib/emulator/events.ts),
 * so the deliveries a capture produces are stored AFTER its response has
 * been read — a count sampled straight away keeps rising, and "the watermark
 * did not move" would be untestable against it. Two equal samples in a row
 * mean ingestion is finished.
 */
async function settledUnseen(request: APIRequestContext): Promise<number> {
  let current = await unseen(request);
  await expect
    .poll(
      async () => {
        const previous = current;
        current = await unseen(request);
        return current === previous;
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  return current;
}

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

  test("tunnel-origin Log in with PayPal requests are blocked (#983)", async ({
    request,
  }) => {
    // The consent page, the code exchange and user info: the proxy.ts host
    // gate answers all three before any of them runs.
    for (const [method, path] of [
      ["GET", "/connect?client_id=x&response_type=code&scope=openid"],
      ["POST", "/api/mock/v1/oauth2/token"],
      ["GET", "/api/mock/v1/identity/openidconnect/userinfo"],
    ] as const) {
      const res = await request.fetch(path, {
        method,
        headers: { host: TUNNEL_HOST },
        maxRedirects: 0,
        ...(method === "POST"
          ? { form: { grant_type: "authorization_code", code: "x" } }
          : {}),
      });
      expect(res.status(), `${method} ${path}`).toBe(404);
      expect(await res.text()).toBe("");
    }
  });

  test("spoofed localhost-prefix hosts don't bypass the gate", async ({
    request,
  }) => {
    // Not the tunnel (no edge header, no trycloudflare.com name), so the
    // refusal says why rather than answering an empty 404 (#1221).
    const res = await request.get("/dashboard", {
      headers: { host: "localhost.evil.example.com" },
      maxRedirects: 0,
    });
    expect(res.status()).toBe(403);
    const body = (await res.json()) as { name: string; message: string };
    expect(body.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_HOST");
    expect(body.message).toContain(
      "This request was addressed to localhost.evil.example.com.",
    );
  });

  test("an Android emulator's 10.0.2.2 Host is told how to reach PayPal Emulator", async ({
    request,
    baseURL,
  }) => {
    const port = new URL(baseURL as string).port;
    const res = await request.get("/dashboard", {
      headers: { host: `10.0.2.2:${port}` },
      maxRedirects: 0,
    });
    expect(res.status()).toBe(403);
    expect(res.headers()["content-type"]).toMatch(/^application\/json/);
    const body = (await res.json()) as { name: string; message: string };
    expect(body.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_HOST");
    expect(body.message).toContain("This request was addressed to 10.0.2.2.");
    expect(body.message).toContain(`adb reverse tcp:${port} tcp:${port}`);
    expect(body.message).toContain(`http://localhost:${port}/docs/mobile`);
  });

  test("tunnel-origin webhook deliveries are refused while no webhook is registered", async ({
    request,
  }) => {
    // The proxy allows POST /api/webhooks/paypal through — the route itself
    // must fail closed when PayPal Emulator never registered a tunnel webhook.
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
 * drive-by page create orders, fire PayPal Emulator-signed webhooks, push payloads at
 * the developer's own handler, and clear the activity badge they had not
 * looked at yet.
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
    expect(body.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_ORIGIN");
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
    expect(body.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_ORIGIN");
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
    // A retry re-sends a stored payload to PAYPAL_EMULATOR_FORWARD_URL, so it is the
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
    // PayPal's SDKs, curl and PayPal Emulator's own client send no Origin — the gate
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

  test("PayPal Emulator's own dashboard origin still works", async ({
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
    expect(body.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_ORIGIN");
  });

  test("the activity watermark refuses a POST carrying a non-loopback Origin", async ({
    request,
  }) => {
    // Something for the badge to count: "the watermark did not move" is only
    // a claim about anything while there is unseen activity to clear (#174).
    await capturedOrder(request);
    const before = await settledUnseen(request);
    expect(before).toBeGreaterThan(0);

    const res = await request.post("/api/paypal-emulator/activity/seen", {
      headers: { origin: DRIVE_BY_ORIGIN },
    });
    expect(res.status()).toBe(403);
    const body = (await res.json()) as { name: string };
    expect(body.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_ORIGIN");

    // The refusal has to be the whole of it: a drive-by page that got a 403
    // and still cleared the badge would be the bug, not the status code.
    expect(await unseen(request)).toBe(before);
  });

  test("PayPal Emulator's own page still clears the activity watermark", async ({
    request,
    baseURL,
  }) => {
    await capturedOrder(request);
    expect(await settledUnseen(request)).toBeGreaterThan(0);

    const res = await request.post("/api/paypal-emulator/activity/seen", {
      headers: { origin: baseURL as string },
    });
    expect(res.status()).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(await unseen(request)).toBe(0);
  });
});
