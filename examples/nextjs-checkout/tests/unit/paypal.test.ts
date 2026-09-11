import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { completedProductCapture } from "../../src/lib/product";
import {
  approvalUrl,
  captureOrder,
  demoAppUrl,
  verifyWebhookDelivery,
  webhookSignatureDiagnostics,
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

    await captureOrder("ORDER-1", "request-1");
    await captureOrder("ORDER-2", "request-2");

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(
      new Headers(fetchMock.mock.calls[2]?.[1]?.headers).get("Authorization"),
    ).toBe("Bearer token-1");

    now.mockReturnValue(issuedAt + 55 * 60 * 1_000);
    await captureOrder("ORDER-3", "request-3");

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

    const first = captureOrder("ORDER-1", "request-1");
    const second = captureOrder("ORDER-2", "request-2");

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

    await expect(captureOrder("ORDER-1", "request-1")).resolves.toMatchObject({
      ok: true,
    });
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

    const result = await captureOrder("ORDER-1", "request-1");

    expect(result).toEqual({
      ok: false,
      message:
        "PayPal declined the selected payment method. Return to the shop and start checkout again to choose another payment method.",
    });
    expect(consoleError).toHaveBeenCalledWith({
      event: "paypal_api_error",
      status: 422,
      errorName: "UNPROCESSABLE_ENTITY",
      issue: "INSTRUMENT_DECLINED",
      debugId: "debug-declined",
    });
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
          "x-studio-webhook-id": "forwarded-webhook",
        }),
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
      "x-studio-webhook-id": "forwarded-webhook",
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
        "PAYPAL_WEBHOOK_ID or x-studio-webhook-id",
      ],
    });

    vi.stubEnv("PAYPAL_WEBHOOK_ID", "  configured-webhook  ");
    expect(webhookSignatureDiagnostics(signed).webhookIdSource).toBe(
      "environment",
    );
    expect(
      webhookSignatureDiagnostics(new Headers()).missingSignatureMetadata,
    ).not.toContain("PAYPAL_WEBHOOK_ID or x-studio-webhook-id");

    // Whitespace only is not a configured id: the forwarded header wins. What
    // is sent to PayPal in that case is asserted by the test below.
    vi.stubEnv("PAYPAL_WEBHOOK_ID", "   ");
    expect(webhookSignatureDiagnostics(signed)).toEqual({
      webhookIdSource: "forwarded_header",
      missingSignatureMetadata: [],
    });
    expect(
      webhookSignatureDiagnostics(new Headers()).missingSignatureMetadata,
    ).toContain("PAYPAL_WEBHOOK_ID or x-studio-webhook-id");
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
          "x-studio-webhook-id": "forwarded-webhook",
        }),
      }),
    ).resolves.toEqual({ ok: true, value: true });

    const body = fetchMock.mock.calls[1]?.[1]?.body;
    if (typeof body !== "string") throw new Error("Expected a JSON body");
    expect(JSON.parse(body)).toMatchObject({
      webhook_id: "forwarded-webhook",
    });
  });

  it("refuses an approval link that is not loopback Studio", async () => {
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
        approvalUrl({
          id: "ORDER-1",
          status: "CREATED",
          approveUrl,
          captures: [],
        }),
        approveUrl,
      ).toMatchObject({ ok: false });
    }
  });

  it("accepts the emulator's own approval link across loopback names", async () => {
    // Verbatim from Studio's offline emulator: its HATEOAS links are built
    // from `localhost` while PAYPAL_API_BASE (stubbed above) is `127.0.0.1`.
    const approveUrl = "http://localhost:2999/api/mock/approve?token=ORDER-1";
    expect(
      approvalUrl({
        id: "ORDER-1",
        status: "CREATED",
        approveUrl,
        captures: [],
      }),
    ).toEqual({ ok: true, value: approveUrl });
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
