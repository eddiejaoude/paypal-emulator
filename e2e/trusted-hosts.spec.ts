import { test, expect } from "./support/coverage-fixture";

/**
 * PAYPAL_EMULATOR_TRUSTED_HOSTS end to end (#1186), on the tunnel server,
 * which lists `trusted-e2e.test` (playwright.config.ts). That server runs
 * `next start`, so a pass here also proves the value is read at runtime and
 * not fixed into the build.
 *
 * A trusted Host passes proxy.ts and the route's own Host gate; the Origin
 * gate, the Cloudflare edge-header rule and every other Host are unchanged.
 *
 * The tunnel server has a stored sandbox profile, so its API target is
 * PayPal's sandbox (answered by the loopback fake PayPal): the recording
 * proxy creates the order there, and the emulator answers with its own
 * "disabled on the sandbox target" refusal, which only a request past both
 * gates can get. tests/unit/route-handler-local-gate.test.ts holds the
 * emulator's 201 under a trusted Host offline. Every request here carries a
 * made-up bearer token: the gates run before any token is looked at, and
 * the fake PayPal behind the proxy accepts any.
 */

const BEARER = { authorization: "Bearer e2e-trusted-host" };

const TRUSTED = "trusted-e2e.test";

const ORDER_BODY = {
  intent: "CAPTURE",
  purchase_units: [{ amount: { currency_code: "USD", value: "13.00" } }],
};

test.describe("PAYPAL_EMULATOR_TRUSTED_HOSTS", () => {
  test("a trusted Host reaches the health route", async ({
    request,
    baseURL,
  }) => {
    const port = new URL(baseURL as string).port;
    const res = await request.get("/api/paypal-emulator/health", {
      headers: { host: `${TRUSTED}:${port}` },
    });
    expect(res.status()).toBe(200);
  });

  test("a trusted Host creates an order through the recording proxy", async ({
    request,
    baseURL,
  }) => {
    const port = new URL(baseURL as string).port;
    const res = await request.post("/api/paypal/v2/checkout/orders", {
      headers: { ...BEARER, host: `${TRUSTED}:${port}` },
      data: ORDER_BODY,
    });
    expect(res.status()).toBe(201);
  });

  test("a trusted Host reaches the emulator past both gates", async ({
    request,
    baseURL,
  }) => {
    const port = new URL(baseURL as string).port;
    const res = await request.post("/api/mock/v2/checkout/orders", {
      headers: { ...BEARER, host: `${TRUSTED}:${port}` },
      data: ORDER_BODY,
    });
    const body = (await res.json()) as { name: string };
    expect(res.status()).toBe(409);
    expect(body.name).toBe("PAYPAL_EMULATOR_LOCAL_EMULATOR_DISABLED");
  });

  test("its own Origin is still refused", async ({ request, baseURL }) => {
    const port = new URL(baseURL as string).port;
    const res = await request.post("/api/mock/v2/checkout/orders", {
      headers: {
        ...BEARER,
        host: `${TRUSTED}:${port}`,
        origin: `http://${TRUSTED}:${port}`,
      },
      data: ORDER_BODY,
    });
    expect(res.status()).toBe(403);
    const body = (await res.json()) as { name: string };
    expect(body.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_ORIGIN");
  });

  test("a Cloudflare edge header under it is still the tunnel", async ({
    request,
    baseURL,
  }) => {
    const port = new URL(baseURL as string).port;
    const res = await request.get("/dashboard", {
      headers: { host: `${TRUSTED}:${port}`, "cf-ray": "8f2c1a3b4d5e6f70-LHR" },
      maxRedirects: 0,
    });
    expect(res.status()).toBe(404);
    expect(await res.text()).toBe("");
  });

  test("a Host that is not listed is still refused", async ({
    request,
    baseURL,
  }) => {
    const port = new URL(baseURL as string).port;
    const res = await request.get("/dashboard", {
      headers: { host: `untrusted-e2e.test:${port}` },
      maxRedirects: 0,
    });
    // Told why, as JSON, since it is not the tunnel (#1221).
    expect(res.status()).toBe(403);
    const body = (await res.json()) as { name: string; message: string };
    expect(body.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_HOST");
    expect(body.message).toContain(
      "This request was addressed to untrusted-e2e.test.",
    );
    // The trusted name is a substring of the refused one, so the refused
    // one comes out before looking: the message must not list the list.
    expect(body.message.replaceAll("untrusted-e2e.test", "")).not.toContain(
      TRUSTED,
    );
  });
});
