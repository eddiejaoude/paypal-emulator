import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST } from "../../src/app/api/webhooks/paypal/route";

const eventBody = JSON.stringify({
  id: "WH-1",
  event_type: "CHECKOUT.ORDER.APPROVED",
  resource: { payer: { email_address: "private@example.test" } },
});

// Fixed ids make correlation observable: every stage of one delivery logs the
// first id, and a second generation would show up as the second id.
const requestIds = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
] as const;

function expectedWebhookLogContext(overrides: Record<string, unknown> = {}) {
  return {
    requestId: requestIds[0],
    eventId: "WH-1",
    eventType: "CHECKOUT.ORDER.APPROVED",
    transmissionId: "transmission-1",
    transmissionTime: "2026-09-11T12:00:00Z",
    authAlgorithm: "SHA256withRSA",
    certificateUrl:
      "https://api-m.sandbox.paypal.com/v1/notifications/certs/CERT-1",
    webhookIdSource: "forwarded_header",
    contentType: "application/json",
    ...overrides,
  };
}

function signedWebhookRequest(
  body = eventBody,
  headerOverrides: Record<string, string> = {},
): Request {
  return new Request("http://127.0.0.1:2998/api/webhooks/paypal", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "paypal-auth-algo": "SHA256withRSA",
      "paypal-cert-url":
        "https://api-m.sandbox.paypal.com/v1/notifications/certs/CERT-1?token=do-not-log",
      "paypal-transmission-id": "transmission-1",
      "paypal-transmission-sig": "do-not-log-signature",
      "paypal-transmission-time": "2026-09-11T12:00:00Z",
      "x-paypal-emulator-webhook-id": "do-not-log-webhook-id",
      "x-paypal-emulator-forwarded": "1",
      ...headerOverrides,
    },
    body,
  });
}

let authIdentity = 0;
let issuedRequestIds = 0;

describe("PayPal webhook route diagnostics", () => {
  beforeEach(() => {
    authIdentity += 1;
    vi.stubEnv("PAYPAL_API_BASE", "http://127.0.0.1:2999/api/paypal");
    vi.stubEnv("PAYPAL_CLIENT_ID", `test-client-${authIdentity}`);
    vi.stubEnv("PAYPAL_CLIENT_SECRET", "test-secret");
    vi.stubEnv("PAYPAL_WEBHOOK_ID", "");

    issuedRequestIds = 0;
    vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
      const id = requestIds[issuedRequestIds];
      issuedRequestIds += 1;
      if (!id) throw new Error("The route generated too many request ids.");
      return id;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("logs malformed JSON without logging the body or signature", async () => {
    const malformedBody =
      '{"id":"WH-private","resource":{"email":"private@example.test"}';
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // Malformed and unsigned at once: the parse stage has to name what is
    // missing, or diagnosing it takes a second delivery.
    const response = await POST(
      signedWebhookRequest(malformedBody, { "paypal-transmission-sig": "" }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      message: "The webhook body is not valid JSON.",
    });
    expect(consoleWarn).toHaveBeenCalledWith({
      event: "paypal_webhook_rejected",
      stage: "parse",
      ...expectedWebhookLogContext({ eventId: null, eventType: null }),
      reason: "The webhook body is not valid JSON.",
      missingSignatureMetadata: ["paypal-transmission-sig"],
      errorName: "SyntaxError",
    });

    const logged = JSON.stringify(consoleWarn.mock.calls);
    expect(logged).not.toContain("private@example.test");
    expect(logged).not.toContain("do-not-log-signature");
    expect(logged).not.toContain("do-not-log-webhook-id");
    expect(logged).not.toContain("token=do-not-log");
  });

  it("logs the missing metadata for a rejected signature check", async () => {
    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const request = new Request("http://127.0.0.1:2998/api/webhooks/paypal", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "paypal-transmission-id": "transmission-1",
      },
      body: eventBody,
    });

    const response = await POST(request);

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      message: "Required PayPal signature headers are missing.",
    });
    expect(consoleWarn).toHaveBeenCalledWith({
      event: "paypal_webhook_rejected",
      stage: "verification",
      ...expectedWebhookLogContext({
        transmissionTime: null,
        authAlgorithm: null,
        certificateUrl: null,
        webhookIdSource: "missing",
      }),
      reason: "Required PayPal signature headers are missing.",
      missingSignatureMetadata: [
        "paypal-auth-algo",
        "paypal-cert-url",
        "paypal-transmission-sig",
        "paypal-transmission-time",
        "PAYPAL_WEBHOOK_ID or x-paypal-emulator-webhook-id",
      ],
    });
    expect(
      JSON.stringify([...consoleInfo.mock.calls, ...consoleWarn.mock.calls]),
    ).not.toContain("private@example.test");
  });

  it("logs and rethrows a body that cannot be read", async () => {
    const readError = new Error("the request body could not be read");
    const request = signedWebhookRequest();
    vi.spyOn(request, "text").mockRejectedValue(readError);
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    await expect(POST(request)).rejects.toBe(readError);
    expect(consoleError).toHaveBeenCalledWith({
      event: "paypal_webhook_body_read_error",
      ...expectedWebhookLogContext({ eventId: null, eventType: null }),
      error: readError,
    });
  });

  it("logs a PayPal verdict of invalid with nothing reported missing", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: "token" }))
      .mockResolvedValueOnce(Response.json({ verification_status: "FAILURE" }));
    vi.stubGlobal("fetch", fetchMock);
    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const response = await POST(signedWebhookRequest());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      message: "The PayPal signature was not valid.",
    });
    expect(consoleInfo).toHaveBeenCalledWith({
      event: "paypal_webhook_received",
      ...expectedWebhookLogContext(),
    });
    expect(consoleWarn).toHaveBeenCalledWith({
      event: "paypal_webhook_rejected",
      stage: "verification",
      ...expectedWebhookLogContext(),
      reason: "The PayPal signature was not valid.",
      missingSignatureMetadata: [],
    });
  });

  it("logs an unparseable certificate URL without its query string", async () => {
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: "token" }))
      .mockResolvedValueOnce(Response.json({ verification_status: "FAILURE" }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "info").mockImplementation(() => {});

    const response = await POST(
      signedWebhookRequest(eventBody, {
        "paypal-cert-url": "certs/CERT-1?token=do-not-log",
      }),
    );

    expect(response.status).toBe(401);
    expect(consoleWarn).toHaveBeenCalledWith({
      event: "paypal_webhook_rejected",
      stage: "verification",
      ...expectedWebhookLogContext({ certificateUrl: "unparseable" }),
      reason: "The PayPal signature was not valid.",
      missingSignatureMetadata: [],
    });
    expect(JSON.stringify(consoleWarn.mock.calls)).not.toContain(
      "token=do-not-log",
    );
  });

  it("truncates an oversized event id and type to 64 characters", async () => {
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => {});
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: "token" }))
      .mockResolvedValueOnce(Response.json({ verification_status: "FAILURE" }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await POST(
      signedWebhookRequest(
        JSON.stringify({
          id: `WH-${"9".repeat(5_000)}`,
          event_type: "T".repeat(65),
        }),
      ),
    );

    expect(response.status).toBe(401);
    expect(consoleInfo).toHaveBeenCalledWith({
      event: "paypal_webhook_received",
      ...expectedWebhookLogContext({
        eventId: `WH-${"9".repeat(61)}...`,
        eventType: `${"T".repeat(64)}...`,
      }),
    });
    expect(JSON.stringify(consoleWarn.mock.calls).length).toBeLessThan(1_000);
  });

  it("logs an event id of exactly 64 characters unchanged", async () => {
    const eventId = `WH-${"9".repeat(61)}`;
    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: "token" }))
      .mockResolvedValueOnce(Response.json({ verification_status: "FAILURE" }));
    vi.stubGlobal("fetch", fetchMock);

    await POST(signedWebhookRequest(JSON.stringify({ id: eventId })));

    expect(eventId).toHaveLength(64);
    expect(consoleInfo).toHaveBeenCalledWith({
      event: "paypal_webhook_received",
      ...expectedWebhookLogContext({ eventId, eventType: null }),
    });
  });

  it("logs the event and transmission after successful verification", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: "token" }))
      .mockResolvedValueOnce(Response.json({ verification_status: "SUCCESS" }));
    vi.stubGlobal("fetch", fetchMock);
    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const response = await POST(signedWebhookRequest());

    expect(response.status).toBe(204);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(consoleInfo).toHaveBeenNthCalledWith(1, {
      event: "paypal_webhook_received",
      ...expectedWebhookLogContext(),
    });
    expect(consoleInfo).toHaveBeenNthCalledWith(2, {
      event: "paypal_webhook_verified",
      ...expectedWebhookLogContext(),
    });
    expect(consoleWarn).not.toHaveBeenCalled();

    const logged = JSON.stringify(consoleInfo.mock.calls);
    expect(logged).not.toContain("private@example.test");
    expect(logged).not.toContain("do-not-log-signature");
    expect(logged).not.toContain("do-not-log-webhook-id");
    expect(logged).not.toContain("token=do-not-log");
  });

  it("logs and rethrows an unexpected verification error", async () => {
    const readError = new Error("verification response could not be read");
    const failedBody = new ReadableStream({
      start(controller) {
        controller.error(readError);
      },
    });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: "token" }))
      .mockResolvedValueOnce(new Response(failedBody, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "info").mockImplementation(() => {});
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    await expect(POST(signedWebhookRequest())).rejects.toBe(readError);
    expect(consoleError).toHaveBeenCalledWith({
      event: "paypal_webhook_verification_error",
      ...expectedWebhookLogContext(),
      error: readError,
    });
  });

  it("verifies a PayPal Emulator forward through PayPal Emulator and a direct delivery against PayPal", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation((input) =>
        Promise.resolve(
          String(input).endsWith("/v1/oauth2/token")
            ? Response.json({ access_token: "token" })
            : Response.json({ verification_status: "SUCCESS" }),
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "info").mockImplementation(() => {});
    // A delivery PayPal made itself carries no PayPal Emulator header, so the webhook
    // id can only come from configuration.
    vi.stubEnv("PAYPAL_WEBHOOK_ID", "configured-webhook");

    const forwarded = await POST(signedWebhookRequest());
    const direct = await POST(
      new Request("http://127.0.0.1:2998/api/webhooks/paypal", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "paypal-auth-algo": "SHA256withRSA",
          "paypal-cert-url":
            "https://api-m.sandbox.paypal.com/v1/notifications/certs/CERT-1",
          "paypal-transmission-id": "transmission-2",
          "paypal-transmission-sig": "do-not-log-signature",
          "paypal-transmission-time": "2026-09-11T12:00:00Z",
        },
        body: eventBody,
      }),
    );

    expect(forwarded.status).toBe(204);
    expect(direct.status).toBe(204);
    // The selector never reaches this route. PayPal Emulator forwarded the first
    // delivery, so PayPal Emulator verifies it and records the exchange; nothing but
    // PayPal can verify the second.
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
      "http://127.0.0.1:2999/api/paypal/v1/oauth2/token",
      "http://127.0.0.1:2999/api/paypal/v1/notifications/verify-webhook-signature",
      "https://api-m.sandbox.paypal.com/v1/oauth2/token",
      "https://api-m.sandbox.paypal.com/v1/notifications/verify-webhook-signature",
    ]);
  });

  it("logs the PayPal error of a rejected delivery under the delivery's request id", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ access_token: "do-not-log-access-token" }),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            name: "VALIDATION_ERROR",
            debug_id: "debug-1",
            details: [{ issue: "INVALID_PARAMETER_SYNTAX" }],
          },
          { status: 400 },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "info").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const response = await POST(signedWebhookRequest());

    expect(response.status).toBe(401);
    expect(consoleError).toHaveBeenCalledExactlyOnceWith({
      event: "paypal_api_error",
      requestId: requestIds[0],
      target: "paypalEmulator",
      path: "/v1/notifications/verify-webhook-signature",
      status: 400,
      errorName: "VALIDATION_ERROR",
      issue: "INVALID_PARAMETER_SYNTAX",
      debugId: "debug-1",
    });
    expect(consoleWarn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: "paypal_webhook_rejected",
        stage: "verification",
        requestId: requestIds[0],
      }),
    );

    // The id travels alone: nothing the client sent PayPal comes with it.
    const logged = JSON.stringify([
      ...consoleWarn.mock.calls,
      ...consoleError.mock.calls,
    ]);
    expect(logged).not.toContain("private@example.test");
    expect(logged).not.toContain("do-not-log-signature");
    expect(logged).not.toContain("do-not-log-webhook-id");
    expect(logged).not.toContain("do-not-log-access-token");
    expect(logged).not.toContain("test-secret");
    expect(logged).not.toContain("Basic ");
  });

  it("gives two concurrent deliveries one request id each, shared with their own PayPal error", async () => {
    // The verifier's answer names the delivery it is about, so a line logged
    // under the other delivery's id cannot pass as this one's.
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation((input, init) => {
        if (String(input).endsWith("/v1/oauth2/token")) {
          return Promise.resolve(Response.json({ access_token: "token" }));
        }
        const body: unknown = JSON.parse(String(init?.body));
        const transmissionId =
          typeof body === "object" && body !== null && "transmission_id" in body
            ? String(body.transmission_id)
            : "unknown";
        return Promise.resolve(
          Response.json(
            { name: "VALIDATION_ERROR", debug_id: `debug-${transmissionId}` },
            { status: 400 },
          ),
        );
      });
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "info").mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const responses = await Promise.all([
      POST(signedWebhookRequest()),
      POST(
        signedWebhookRequest(eventBody, {
          "paypal-transmission-id": "transmission-2",
        }),
      ),
    ]);

    expect(responses.map((response) => response.status)).toEqual([401, 401]);
    for (const [requestId, transmissionId] of [
      [requestIds[0], "transmission-1"],
      [requestIds[1], "transmission-2"],
    ] as const) {
      expect(consoleWarn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "paypal_webhook_rejected",
          requestId,
          transmissionId,
        }),
      );
      expect(consoleError).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "paypal_api_error",
          requestId,
          path: "/v1/notifications/verify-webhook-signature",
          debugId: `debug-${transmissionId}`,
        }),
      );
    }
    expect(consoleError).toHaveBeenCalledTimes(2);
  });
});
