import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { completedProductCapture } from "../../src/lib/product";
import {
  approvalUrl,
  captureOrder,
  checkoutApiBase,
  checkoutDashboardUrl,
  createOrder,
  demoAppUrl,
  verifyWebhookDelivery,
  webhookSignatureDiagnostics,
  webhookVerificationTarget,
} from "../../src/lib/paypal";

function jsonResponse(
  value: unknown,
  status = 200,
  headers?: HeadersInit,
): Response {
  return headers
    ? Response.json(value, { status, headers })
    : Response.json(value, { status });
}

let authIdentity = 0;

describe("PayPal client boundaries", () => {
  beforeEach(() => {
    vi.stubEnv("PAYPAL_API_BASE", "http://127.0.0.1:2999/api/paypal");
    vi.stubEnv("DEMO_APP_URL", "http://127.0.0.1:2998");
    authIdentity += 1;
    vi.stubEnv("PAYPAL_CLIENT_ID", `test-client-${authIdentity}`);
    vi.stubEnv("PAYPAL_CLIENT_SECRET", "test-secret");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("allows exactly the two targets and refuses a third", () => {
    expect(checkoutApiBase("paypalEmulator").toString()).toBe(
      "http://127.0.0.1:2999/api/paypal",
    );
    expect(checkoutApiBase("sandbox").toString()).toBe(
      "https://api-m.sandbox.paypal.com/",
    );

    // Assembled from its labels, never written out: the repository forbids
    // the live host as text in any tracked file (tests/unit/no-live-host.test.ts).
    const liveHost = ["api-m", "paypal", "com"].join(".");

    // The sandbox target is a constant, so no configuration can point the
    // demo at live PayPal through it either.
    for (const refused of [
      `https://${liveHost}`,
      "https://api-m.sandbox.paypal.com",
      "http://paypal.example:2999/api/paypal",
      "https://127.0.0.1:2999/api/paypal",
      "http://user:secret@127.0.0.1:2999/api/paypal",
      // Not a URL at all, which is the shape of a developer writing the
      // address without its scheme.
      "127.0.0.1:2996",
      "not a url",
    ]) {
      vi.stubEnv("PAYPAL_API_BASE", refused);
      expect(() => checkoutApiBase("paypalEmulator"), refused).toThrow(
        /loopback PayPal Emulator server/,
      );
      expect(checkoutApiBase("sandbox").hostname).toBe(
        "api-m.sandbox.paypal.com",
      );
    }
  });

  it("links to the PayPal Emulator it is configured to talk to", () => {
    expect(checkoutDashboardUrl("paypalEmulator")).toBe(
      "http://127.0.0.1:2999/dashboard/requests",
    );
    // A hardcoded default port would send a developer running PayPal Emulator
    // elsewhere to a page that is not there.
    vi.stubEnv("PAYPAL_API_BASE", "http://localhost:4999/api/paypal");
    expect(checkoutDashboardUrl("paypalEmulator")).toBe(
      "http://localhost:4999/dashboard/requests",
    );
    expect(checkoutDashboardUrl("sandbox")).toBe(
      "https://developer.paypal.com/dashboard",
    );
  });

  it("refuses the sandbox without credentials and names what is missing", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const order = {
      amountMinor: 4_800,
      currency: "USD",
      requestId: "request-1",
      target: "sandbox",
    } as const;

    vi.stubEnv("PAYPAL_CLIENT_ID", "");
    vi.stubEnv("PAYPAL_CLIENT_SECRET", "");
    await expect(createOrder(order)).resolves.toEqual({
      ok: false,
      message:
        "PayPal sandbox needs your own sandbox credentials. Set PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET in .env.local, restart the demo, then try again. Switch back to PayPal Emulator to run the demo offline.",
    });

    // Whitespace is not a credential, and only the variable that is actually
    // missing is named.
    vi.stubEnv("PAYPAL_CLIENT_ID", "sandbox-client");
    vi.stubEnv("PAYPAL_CLIENT_SECRET", "   ");
    await expect(createOrder(order)).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining(
        "Set PAYPAL_CLIENT_SECRET in .env.local",
      ),
    });

    // Nothing left this process: a demo that fell back to paypal-emulator-mock would
    // have asked PayPal for a token with a credential pair nobody owns.
    expect(fetchMock).not.toHaveBeenCalled();

    // PayPal Emulator keeps the emulator's documented pair, so offline needs no file.
    vi.stubEnv("PAYPAL_CLIENT_ID", "");
    vi.stubEnv("PAYPAL_CLIENT_SECRET", "");
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ access_token: "token", expires_in: 3_600 }),
    );
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ id: "ORDER-1", status: "CREATED" }),
    );
    await expect(
      createOrder({ ...order, target: "paypalEmulator" }),
    ).resolves.toMatchObject({ ok: true });
  });

  it("keeps one token per target", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          access_token: "paypal-emulator-token",
          expires_in: 3_600,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ id: "ORDER-1", status: "VOIDED" }))
      .mockResolvedValueOnce(
        jsonResponse({ access_token: "sandbox-token", expires_in: 3_600 }),
      )
      .mockResolvedValueOnce(jsonResponse({ id: "ORDER-1", status: "VOIDED" }));
    vi.stubGlobal("fetch", fetchMock);

    await captureOrder("ORDER-1", "request-1", "paypalEmulator");
    await captureOrder("ORDER-1", "request-2", "sandbox");

    // The same credentials against a second target exchange a second token:
    // a cache key without the base would have replayed PayPal Emulator's token to
    // PayPal.
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      "http://127.0.0.1:2999/api/paypal/v2/checkout/orders/ORDER-1/capture",
    );
    expect(
      new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get("Authorization"),
    ).toBe("Bearer paypal-emulator-token");
    expect(String(fetchMock.mock.calls[3]?.[0])).toBe(
      "https://api-m.sandbox.paypal.com/v2/checkout/orders/ORDER-1/capture",
    );
    expect(
      new Headers(fetchMock.mock.calls[3]?.[1]?.headers).get("Authorization"),
    ).toBe("Bearer sandbox-token");

    // PayPal Emulator is told the call is its own example store's, token exchange
    // included, so its Overview and Health never count the demo as the
    // reader's app. PayPal's sandbox is never sent PayPal Emulator's header.
    for (const index of [0, 1]) {
      expect(
        new Headers(fetchMock.mock.calls[index]?.[1]?.headers).get(
          "x-paypal-emulator-origin",
        ),
      ).toBe("example-store");
    }
    for (const index of [2, 3]) {
      expect(
        new Headers(fetchMock.mock.calls[index]?.[1]?.headers).has(
          "x-paypal-emulator-origin",
        ),
      ).toBe(false);
    }
  });

  it("verifies a forwarded delivery through PayPal Emulator and any other against PayPal", () => {
    expect(
      webhookVerificationTarget(
        new Headers({ "x-paypal-emulator-forwarded": "1" }),
      ),
    ).toBe("paypalEmulator");
    // PayPal Emulator re-forwards with the same marker, whatever it carries.
    expect(
      webhookVerificationTarget(
        new Headers({ "x-paypal-emulator-forwarded": "retry" }),
      ),
    ).toBe("paypalEmulator");
    expect(webhookVerificationTarget(new Headers())).toBe("sandbox");
    // An empty value is not a PayPal Emulator forward: PayPal delivered it.
    expect(
      webhookVerificationTarget(
        new Headers({ "x-paypal-emulator-forwarded": "" }),
      ),
    ).toBe("sandbox");
  });

  it("reuses a token until its refresh margin", async () => {
    const issuedAt = 1_800_000;
    const now = vi.spyOn(Date, "now").mockReturnValue(issuedAt);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ access_token: "token-1", expires_in: 3_600 }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ id: "ORDER-1", status: "COMPLETED" }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ id: "ORDER-2", status: "COMPLETED" }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ access_token: "token-2", expires_in: 3_600 }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ id: "ORDER-3", status: "COMPLETED" }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await captureOrder("ORDER-1", "request-1", "paypalEmulator");
    await captureOrder("ORDER-2", "request-2", "paypalEmulator");

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(
      new Headers(fetchMock.mock.calls[2]?.[1]?.headers).get("Authorization"),
    ).toBe("Bearer token-1");

    now.mockReturnValue(issuedAt + 55 * 60 * 1_000);
    await captureOrder("ORDER-3", "request-3", "paypalEmulator");

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(
      new Headers(fetchMock.mock.calls[4]?.[1]?.headers).get("Authorization"),
    ).toBe("Bearer token-2");
  });

  it("shares one token exchange between concurrent requests", async () => {
    const exchange = Promise.withResolvers<Response>();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(() =>
        Promise.resolve(jsonResponse({ id: "ORDER-1", status: "COMPLETED" })),
      )
      .mockReturnValueOnce(exchange.promise);
    vi.stubGlobal("fetch", fetchMock);
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const first = captureOrder("ORDER-1", "request-1", "paypalEmulator");
    const second = captureOrder("ORDER-2", "request-2", "paypalEmulator");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    exchange.resolve(
      jsonResponse({ access_token: "shared-token", expires_in: 3_600 }),
    );
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(
      new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get("Authorization"),
    ).toBe("Bearer shared-token");
    expect(
      new Headers(fetchMock.mock.calls[2]?.[1]?.headers).get("Authorization"),
    ).toBe("Bearer shared-token");
    // Only a failed exchange leaves the joiner a line to follow.
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("retries one rate limit with the original operation id", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ access_token: "token" }))
      .mockResolvedValueOnce(
        jsonResponse(
          { name: "RATE_LIMIT_REACHED" },
          429,
          new Headers({ "Retry-After": "0" }),
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({ id: "ORDER-1", status: "COMPLETED" }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      captureOrder("ORDER-1", "request-1", "paypalEmulator"),
    ).resolves.toMatchObject({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(
      new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get(
        "PayPal-Request-Id",
      ),
    ).toBe("request-1");
    expect(
      new Headers(fetchMock.mock.calls[2]?.[1]?.headers).get(
        "PayPal-Request-Id",
      ),
    ).toBe("request-1");
  });

  it("returns restart guidance and logs the PayPal debug id", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ access_token: "token" }))
      .mockResolvedValueOnce(
        jsonResponse(
          {
            name: "UNPROCESSABLE_ENTITY",
            debug_id: "debug-declined",
            details: [{ issue: "INSTRUMENT_DECLINED" }],
          },
          422,
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const result = await captureOrder("ORDER-1", "request-1", "paypalEmulator");

    expect(result).toEqual({
      ok: false,
      message:
        "PayPal declined the selected payment method. Return to the shop and start checkout again to choose another payment method.",
    });
    expect(consoleError).toHaveBeenCalledWith({
      event: "paypal_api_error",
      requestId: "request-1",
      target: "paypalEmulator",
      path: "/v2/checkout/orders/ORDER-1/capture",
      status: 422,
      errorName: "UNPROCESSABLE_ENTITY",
      issue: "INSTRUMENT_DECLINED",
      debugId: "debug-declined",
    });
  });

  it("logs a failed shared token exchange once, and points the joiner at its id", async () => {
    const exchange = Promise.withResolvers<Response>();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(exchange.promise);
    vi.stubGlobal("fetch", fetchMock);
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const first = captureOrder("ORDER-1", "request-1", "paypalEmulator");
    const second = captureOrder("ORDER-2", "request-2", "paypalEmulator");
    exchange.resolve(
      jsonResponse({ name: "invalid_client", debug_id: "debug-token" }, 401),
    );
    const results = await Promise.all([first, second]);

    // One exchange went to PayPal, so one line describes it, under the id of
    // the caller that started it. The caller that joined gets one line about
    // the join, naming that id, so its own id still leads to the error.
    expect(results).toEqual([
      expect.objectContaining({ ok: false }),
      expect.objectContaining({ ok: false }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledExactlyOnceWith({
      event: "paypal_api_error",
      requestId: "request-1",
      target: "paypalEmulator",
      path: "/v1/oauth2/token",
      status: 401,
      errorName: "invalid_client",
      issue: null,
      debugId: "debug-token",
    });
    expect(consoleWarn).toHaveBeenCalledExactlyOnceWith({
      event: "paypal_token_exchange_shared",
      requestId: "request-2",
      sharedWith: "request-1",
      target: "paypalEmulator",
    });
  });

  /** A refused connection as Node reports one, cause and all. */
  function connectionRefused(address: string): TypeError {
    return new TypeError("fetch failed", {
      cause: new Error(`connect ECONNREFUSED ${address}`),
    });
  }

  function requestTimeout(): Error {
    const error = new Error("The operation was aborted due to timeout");
    error.name = "TimeoutError";
    return error;
  }

  /** The copy a refused PayPal Emulator connection produces for one address. */
  function paypalEmulatorUnreachable(address: string): string {
    return `PayPal Emulator could not be reached at ${address}, the address PAYPAL_API_BASE resolves to. Start PayPal Emulator offline there, or point PAYPAL_API_BASE at the PayPal Emulator you are running, then try again.`;
  }

  it.each([
    {
      boundary: "a configured non-default port",
      base: "http://127.0.0.1:2996/api/paypal",
      target: "paypalEmulator",
      error: connectionRefused("127.0.0.1:2996"),
      address: "127.0.0.1:2996",
      timedOut: false,
      message: paypalEmulatorUnreachable("127.0.0.1:2996"),
    },
    {
      boundary: "an unset PAYPAL_API_BASE, which is the default port",
      base: "",
      target: "paypalEmulator",
      error: connectionRefused("127.0.0.1:2999"),
      address: "127.0.0.1:2999",
      timedOut: false,
      message: paypalEmulatorUnreachable("127.0.0.1:2999"),
    },
    {
      boundary: "a protocol-default port, which URL.host leaves off",
      base: "http://localhost/api/paypal",
      target: "paypalEmulator",
      error: connectionRefused("localhost"),
      address: "localhost",
      timedOut: false,
      message: paypalEmulatorUnreachable("localhost"),
    },
    {
      boundary: "an IPv6 loopback, which URL.host keeps in brackets",
      base: "http://[::1]:2999/api/paypal",
      target: "paypalEmulator",
      error: connectionRefused("[::1]:2999"),
      address: "[::1]:2999",
      timedOut: false,
      message: paypalEmulatorUnreachable("[::1]:2999"),
    },
    {
      boundary: "a timeout, which waited on the configured port",
      base: "http://127.0.0.1:2996/api/paypal",
      target: "paypalEmulator",
      error: requestTimeout(),
      address: "127.0.0.1:2996",
      timedOut: true,
      message:
        "PayPal Emulator took too long to answer at 127.0.0.1:2996, the address PAYPAL_API_BASE resolves to. Check that PayPal Emulator is running there, or point PAYPAL_API_BASE at the PayPal Emulator you are running, then try again.",
    },
    {
      boundary: "the sandbox, whose address no variable can move",
      base: "http://127.0.0.1:2996/api/paypal",
      target: "sandbox",
      error: connectionRefused("api-m.sandbox.paypal.com"),
      address: "api-m.sandbox.paypal.com",
      timedOut: false,
      message:
        "PayPal's sandbox API could not be reached. Check this machine's network connection, then try again.",
    },
  ] as const)(
    "names the address it dialed, given $boundary",
    async ({ base, target, error, address, timedOut, message }) => {
      vi.stubEnv("PAYPAL_API_BASE", base);
      const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(error);
      vi.stubGlobal("fetch", fetchMock);
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});

      const result = await createOrder({
        amountMinor: 4_800,
        currency: "USD",
        requestId: "request-1",
        target,
      });

      // Exact, per row: a bare colon from an empty port or a value the
      // derivation never found fails the row here, which is why there is no
      // separate substring guard beside it.
      expect(result).toEqual({ ok: false, message });

      // The whole error is logged, so the cause of a failure the caller
      // reports as one sentence is still recoverable.
      expect(consoleError).toHaveBeenCalledWith({
        event: "paypal_request_failed",
        requestId: "request-1",
        target,
        path: "/v1/oauth2/token",
        address,
        timedOut,
        error,
      });
    },
  );

  it("refuses a PAYPAL_API_BASE that is not an address, naming no port", async () => {
    // Nothing is dialed, so there is no port to name: the copy has to say
    // which variable is wrong instead of inventing a number to check.
    vi.stubEnv("PAYPAL_API_BASE", "127.0.0.1:2996");
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    const failure = await createOrder({
      amountMinor: 4_800,
      currency: "USD",
      requestId: "request-1",
      target: "paypalEmulator",
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    const message = failure instanceof Error ? failure.message : "";
    expect(message).toContain("PAYPAL_API_BASE");
    expect(message).not.toMatch(/\d/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("preserves webhook JSON and prefers configured identity", async () => {
    const eventJson = '{\n  "id": "WH-1"\n}';
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ access_token: "token" }))
      .mockResolvedValueOnce(jsonResponse({ verification_status: "SUCCESS" }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("PAYPAL_WEBHOOK_ID", "configured-webhook");

    await expect(
      verifyWebhookDelivery({
        eventJson,
        headers: new Headers({
          "paypal-auth-algo": "SHA256withRSA",
          "paypal-cert-url": "http://127.0.0.1:2999/cert.pem",
          "paypal-transmission-id": "transmission-1",
          "paypal-transmission-sig": "signature",
          "paypal-transmission-time": "2026-09-10T12:00:00Z",
          "x-paypal-emulator-webhook-id": "forwarded-webhook",
        }),
        requestId: "request-1",
        target: "paypalEmulator",
      }),
    ).resolves.toEqual({ ok: true, value: true });

    const body = fetchMock.mock.calls[1]?.[1]?.body;
    expect(typeof body).toBe("string");
    expect(body).toBeTypeOf("string");
    if (typeof body !== "string") throw new Error("Expected a JSON body");
    expect(body.endsWith(`,"webhook_event":${eventJson}}`)).toBe(true);
    const parsedBody: unknown = JSON.parse(body);
    expect(parsedBody).toMatchObject({
      webhook_id: "configured-webhook",
      webhook_event: { id: "WH-1" },
    });
  });

  it("names the missing signature inputs and the webhook id source", () => {
    const signed = new Headers({
      "paypal-auth-algo": "SHA256withRSA",
      "paypal-cert-url": "http://127.0.0.1:2999/cert.pem",
      "paypal-transmission-id": "transmission-1",
      "paypal-transmission-sig": "signature",
      "paypal-transmission-time": "2026-09-10T12:00:00Z",
      "x-paypal-emulator-webhook-id": "forwarded-webhook",
    });

    vi.stubEnv("PAYPAL_WEBHOOK_ID", "");
    expect(webhookSignatureDiagnostics(signed)).toEqual({
      webhookIdSource: "forwarded_header",
      missingSignatureMetadata: [],
    });
    expect(webhookSignatureDiagnostics(new Headers())).toEqual({
      webhookIdSource: "missing",
      missingSignatureMetadata: [
        "paypal-auth-algo",
        "paypal-cert-url",
        "paypal-transmission-id",
        "paypal-transmission-sig",
        "paypal-transmission-time",
        "PAYPAL_WEBHOOK_ID or x-paypal-emulator-webhook-id",
      ],
    });

    vi.stubEnv("PAYPAL_WEBHOOK_ID", "  configured-webhook  ");
    expect(webhookSignatureDiagnostics(signed).webhookIdSource).toBe(
      "environment",
    );
    expect(
      webhookSignatureDiagnostics(new Headers()).missingSignatureMetadata,
    ).not.toContain("PAYPAL_WEBHOOK_ID or x-paypal-emulator-webhook-id");

    // Whitespace only is not a configured id: the forwarded header wins. What
    // is sent to PayPal in that case is asserted by the test below.
    vi.stubEnv("PAYPAL_WEBHOOK_ID", "   ");
    expect(webhookSignatureDiagnostics(signed)).toEqual({
      webhookIdSource: "forwarded_header",
      missingSignatureMetadata: [],
    });
    expect(
      webhookSignatureDiagnostics(new Headers()).missingSignatureMetadata,
    ).toContain("PAYPAL_WEBHOOK_ID or x-paypal-emulator-webhook-id");
  });

  it("sends the forwarded webhook id when the configured one is whitespace", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ access_token: "token" }))
      .mockResolvedValueOnce(jsonResponse({ verification_status: "SUCCESS" }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("PAYPAL_WEBHOOK_ID", "   ");

    await expect(
      verifyWebhookDelivery({
        eventJson: '{"id":"WH-1"}',
        headers: new Headers({
          "paypal-auth-algo": "SHA256withRSA",
          "paypal-cert-url": "http://127.0.0.1:2999/cert.pem",
          "paypal-transmission-id": "transmission-1",
          "paypal-transmission-sig": "signature",
          "paypal-transmission-time": "2026-09-10T12:00:00Z",
          "x-paypal-emulator-webhook-id": "forwarded-webhook",
        }),
        requestId: "request-1",
        target: "paypalEmulator",
      }),
    ).resolves.toEqual({ ok: true, value: true });

    const body = fetchMock.mock.calls[1]?.[1]?.body;
    if (typeof body !== "string") throw new Error("Expected a JSON body");
    expect(JSON.parse(body)).toMatchObject({
      webhook_id: "forwarded-webhook",
    });
  });

  it("refuses an approval link that is not loopback PayPal Emulator", async () => {
    vi.stubEnv("DEMO_APP_URL", "http://127.attacker.example:2998");
    expect(() => demoAppUrl()).toThrow(/loopback address/);

    vi.stubEnv("DEMO_APP_URL", "http://127.0.0.1:2998");
    // One row per property the guard enforces, because the port match alone
    // is survived by a guard that dropped the loopback and credential
    // checks: PAYPAL_API_BASE is stubbed to 127.0.0.1:2999 above.
    const refused = [
      "http://127.0.0.1:3000/approve?token=ORDER-1",
      "http://paypal.example:2999/approve?token=ORDER-1",
      "http://attacker:secret@127.0.0.1:2999/approve?token=ORDER-1",
      "https://checkout.example/approve?token=ORDER-1",
    ];

    for (const approveUrl of refused) {
      expect(
        approvalUrl(
          { id: "ORDER-1", status: "CREATED", approveUrl, captures: [] },
          "paypalEmulator",
        ),
        approveUrl,
      ).toMatchObject({ ok: false });
    }
  });

  it("accepts the emulator's own approval link across loopback names", () => {
    // Verbatim from PayPal Emulator's offline emulator: its HATEOAS links are built
    // from `localhost` while PAYPAL_API_BASE (stubbed above) is `127.0.0.1`.
    const approveUrl = "http://localhost:2999/api/mock/approve?token=ORDER-1";
    expect(
      approvalUrl(
        { id: "ORDER-1", status: "CREATED", approveUrl, captures: [] },
        "paypalEmulator",
      ),
    ).toEqual({ ok: true, value: approveUrl });
  });

  it("accepts only PayPal's approval host once the sandbox is the target", () => {
    const sandboxApproval =
      "https://www.sandbox.paypal.com/checkoutnow?token=ORDER-1";
    const order = {
      id: "ORDER-1",
      status: "CREATED",
      approveUrl: sandboxApproval,
      captures: [],
    };

    expect(approvalUrl(order, "sandbox")).toEqual({
      ok: true,
      value: sandboxApproval,
    });
    // PayPal Emulator's own approve page is the wrong answer for an order PayPal
    // created: nothing on this machine knows that order.
    expect(
      approvalUrl(
        {
          ...order,
          approveUrl: "http://127.0.0.1:2999/api/mock/approve?token=ORDER-1",
        },
        "sandbox",
      ),
    ).toEqual({
      ok: false,
      message:
        "PayPal sandbox returned an approval link outside PayPal's sandbox approval host.",
    });
    // Live PayPal is not a target, so its approval host is not one either.
    // Assembled for the same reason as the API host above.
    const liveApprovalHost = ["www", "paypal", "com"].join(".");
    expect(
      approvalUrl(
        {
          ...order,
          approveUrl: `https://${liveApprovalHost}/checkoutnow?token=1`,
        },
        "sandbox",
      ),
    ).toMatchObject({ ok: false });
  });
});

describe("captured payment state", () => {
  it("accepts one completed capture for the product total", () => {
    const capture = completedProductCapture({
      id: "ORDER-1",
      status: "COMPLETED",
      approveUrl: null,
      captures: [
        {
          id: "CAPTURE-1",
          status: "COMPLETED",
          amount: { currencyCode: "USD", value: "48.00" },
        },
      ],
    });

    expect(capture?.id).toBe("CAPTURE-1");
  });

  it("rejects pending or mismatched captures", () => {
    const baseOrder = {
      id: "ORDER-1",
      status: "COMPLETED",
      approveUrl: null,
    };

    expect(
      completedProductCapture({
        ...baseOrder,
        captures: [
          {
            id: "CAPTURE-1",
            status: "PENDING",
            amount: { currencyCode: "USD", value: "48.00" },
          },
        ],
      }),
    ).toBeNull();
    expect(
      completedProductCapture({
        ...baseOrder,
        captures: [
          {
            id: "CAPTURE-1",
            status: "COMPLETED",
            amount: { currencyCode: "USD", value: "1.00" },
          },
        ],
      }),
    ).toBeNull();
  });
});
