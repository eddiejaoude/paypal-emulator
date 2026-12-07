/**
 * The one recorder every API Requests row goes through (#1239): the proxy,
 * `paypalRequest`, and the in-process emulator calls the dashboard actions
 * and the MCP `create_invoice` tool wrap.
 *
 * Against a real SQLite file through the real store, because what matters is
 * the row a reader gets back: redacted, truncated, attributed, and with no
 * health sample when PayPal Emulator sent the call itself.
 *
 * Reached through `await import`, as every database test here is: the
 * throwaway data dir has to be in place before the module graph gets
 * anywhere near lib/db (tests/support/temp-data-dir.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { TRUNCATED_SUFFIX } from "@/lib/redact";
import type { ApiCallRecord } from "@/lib/api-log-record";
import type * as ApiLogStore from "@/lib/api-log-store";

tempDataDir("api-log-record", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

beforeEach(async () => {
  const { getDb } = await import("@/lib/db");
  const db = await getDb();
  await db.batch(
    [
      "DELETE FROM health_buckets",
      "DELETE FROM api_logs",
      "DELETE FROM api_log_resources",
    ],
    "write",
  );
});

afterEach(() => {
  vi.doUnmock("@/lib/api-log-store");
  vi.resetModules();
});

function call(over: Partial<ApiCallRecord> & { id: string }): ApiCallRecord {
  return {
    method: "POST",
    path: "/v2/checkout/orders",
    status: 201,
    durationMs: 12,
    target: "emulator",
    requestHeaders: {},
    responseHeaders: { "content-type": "application/json" },
    requestBody: "{}",
    responseBody: JSON.stringify({ id: "ORDER-REC-1", status: "CREATED" }),
    ...over,
  };
}

async function row(id: string) {
  const { getApiLogById } = await import("@/lib/api-log-store");
  return getApiLogById(id);
}

async function healthSampleCount(): Promise<number> {
  const { getDb } = await import("@/lib/db");
  const db = await getDb();
  const result = await db.execute(
    "SELECT COALESCE(SUM(count), 0) AS n FROM health_buckets",
  );
  return Number(result.rows[0]?.n ?? 0);
}

describe("newApiLogId (#1484)", () => {
  it("keeps the req-<ms>-<6 base 36> shape without calling Math.random", async () => {
    const { newApiLogId } = await import("@/lib/api-log-record");
    const spy = vi.spyOn(Math, "random");
    try {
      const ids = Array.from({ length: 50 }, () => newApiLogId());
      for (const id of ids) expect(id).toMatch(/^req-\d+-[0-9a-z]{6}$/);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("recordApiCall", () => {
  it("stores the redacted, truncated call with its origin and resource ids", async () => {
    const { recordApiCall, MAX_RESPONSE_BODY_STORED } =
      await import("@/lib/api-log-record");
    const { resourceRefs } = await recordApiCall(
      call({
        id: "REC-REDACT",
        origin: "dashboard",
        requestHeaders: { authorization: "Bearer ••••••••" },
        requestBody: JSON.stringify({ client_secret: "shh-not-stored" }),
        responseBody: JSON.stringify({
          id: "ORDER-REC-1",
          note: "x".repeat(MAX_RESPONSE_BODY_STORED + 50),
        }),
      }),
    );

    const stored = await row("REC-REDACT");
    expect(stored?.origin).toBe("dashboard");
    expect(stored?.requestBody).not.toContain("shh-not-stored");
    expect(stored?.requestBody).toContain("••••••••");
    expect(stored?.responseBody.endsWith(TRUNCATED_SUFFIX)).toBe(true);
    expect(stored?.responseBody.length).toBe(
      MAX_RESPONSE_BODY_STORED + TRUNCATED_SUFFIX.length,
    );
    // Read off the whole answer before the cut, so the id survives it.
    expect(resourceRefs).toContainEqual(
      expect.objectContaining({ kind: "order", id: "ORDER-REC-1" }),
    );
  });

  it("adds a health sample for the developer's app, and none when an origin is set", async () => {
    const { recordApiCall } = await import("@/lib/api-log-record");
    await recordApiCall(call({ id: "REC-APP", targetMs: 12 }));
    const afterApp = await healthSampleCount();
    expect(afterApp).toBeGreaterThan(0);

    for (const origin of ["mcp", "dashboard"] as const) {
      await recordApiCall(call({ id: `REC-${origin}`, origin, targetMs: 12 }));
    }
    expect(await healthSampleCount()).toBe(afterApp);
    expect((await row("REC-mcp"))?.origin).toBe("mcp");
    expect((await row("REC-dashboard"))?.origin).toBe("dashboard");
  });

  it("keeps the masked User-Agent and the assertion's claims, never the token", async () => {
    const { recordApiCall } = await import("@/lib/api-log-record");
    const assertion =
      "ew0KICAiYWxnIjogIm5vbmUiDQp9.ew0KICAiaXNzIjogImNsaWVudF9pZCIsDQogICJwYXllcl9pZCI6ICJtZXJjaGFudF9wYXllcl9pZCINCn0=.";
    await recordApiCall(
      call({
        id: "REC-CALLER",
        userAgentHeader: "my-client/1.0 authorization=Bearer abc123",
        authAssertionHeader: assertion,
      }),
    );
    const stored = await row("REC-CALLER");
    expect(stored?.userAgent).toBe(
      "my-client/1.0 authorization=Bearer ••••••••",
    );
    expect(stored?.authAssertion).toEqual({
      alg: "none",
      signed: false,
      iss: "client_id",
      payer_id: "merchant_payer_id",
    });
    expect(JSON.stringify(stored)).not.toContain(assertion);
  });

  it("stores neither caller field when neither header was sent", async () => {
    const { recordApiCall } = await import("@/lib/api-log-record");
    await recordApiCall(call({ id: "REC-NO-CALLER" }));
    const stored = await row("REC-NO-CALLER");
    expect(stored).toBeDefined();
    expect(stored).not.toHaveProperty("userAgent");
    expect(stored).not.toHaveProperty("authAssertion");
  });

  it("does not throw when the row cannot be written", async () => {
    vi.resetModules();
    const addApiLog = vi.fn().mockRejectedValue(new Error("disk is full"));
    vi.doMock("@/lib/api-log-store", async (importOriginal) => ({
      ...(await importOriginal<typeof ApiLogStore>()),
      addApiLog,
    }));
    const { recordApiCall } = await import("@/lib/api-log-record");
    await expect(
      recordApiCall(call({ id: "REC-UNWRITABLE" })),
    ).resolves.toEqual({ resourceRefs: expect.any(Array) });
    expect(addApiLog).toHaveBeenCalledOnce();
  });
});

describe("recordedEmulatorCall", () => {
  it("records a JSON answer as the route it stands in for, as the dashboard's by default", async () => {
    const { recordedEmulatorCall } = await import("@/lib/api-log-record");
    const response = await recordedEmulatorCall(
      {
        method: "POST",
        path: "/v1/customer/disputes/PP-D-1/adjudicate",
        body: { adjudication_outcome: "BUYER_FAVOR" },
      },
      async () => ({
        status: 200,
        body: { links: [], debug_id: "dbg-emulator-1" },
      }),
    );
    expect(response.status).toBe(200);

    const { getApiLogs } = await import("@/lib/api-log-store");
    const [stored] = await getApiLogs(5);
    expect(stored).toMatchObject({
      method: "POST",
      path: "/v1/customer/disputes/PP-D-1/adjudicate",
      status: 200,
      target: "emulator",
      origin: "dashboard",
      debugId: "dbg-emulator-1",
      requestHeaders: {},
      responseHeaders: { "content-type": "application/json" },
      requestBody: JSON.stringify({ adjudication_outcome: "BUYER_FAVOR" }),
      responseBody: JSON.stringify({ links: [], debug_id: "dbg-emulator-1" }),
    });
    expect(stored).not.toHaveProperty("sessionId");
  });

  it("records an MCP tool's call as mcp, and an empty body when none was sent", async () => {
    const { recordedEmulatorCall } = await import("@/lib/api-log-record");
    const { withCallOrigin } = await import("@/lib/call-origin");
    await withCallOrigin("mcp", () =>
      recordedEmulatorCall(
        { method: "DELETE", path: "/v3/vault/payment-tokens/TOKEN-1" },
        async () => ({ status: 204, body: null }),
      ),
    );
    const { getApiLogs } = await import("@/lib/api-log-store");
    const [stored] = await getApiLogs(5);
    expect(stored).toMatchObject({
      status: 204,
      origin: "mcp",
      requestBody: "",
      responseBody: "",
      // No body, so /api/mock would add no content type either.
      responseHeaders: {},
    });
  });

  it("records a text answer as-is and bytes as a placeholder", async () => {
    const { recordedEmulatorCall } = await import("@/lib/api-log-record");
    await recordedEmulatorCall(
      { method: "POST", path: "/v1/text" },
      async () => ({
        status: 200,
        body: "-----BEGIN CERTIFICATE-----",
        headers: { "content-type": "text/plain" },
      }),
    );
    await recordedEmulatorCall(
      { method: "POST", path: "/v1/bytes" },
      async () => ({
        status: 200,
        body: new Uint8Array([137, 80, 78, 71]),
        headers: { "content-type": "image/png" },
      }),
    );
    const { getApiLogs } = await import("@/lib/api-log-store");
    const logs = await getApiLogs(5);
    expect(logs.find((log) => log.path === "/v1/text")?.responseBody).toBe(
      "-----BEGIN CERTIFICATE-----",
    );
    expect(logs.find((log) => log.path === "/v1/bytes")?.responseBody).toBe(
      "<binary image/png, 4 bytes>",
    );
  });

  it("records a handler that threw as status 0 with its message, and rethrows it", async () => {
    const { recordedEmulatorCall } = await import("@/lib/api-log-record");
    const failure = new Error("handler exploded");
    await expect(
      recordedEmulatorCall(
        { method: "POST", path: "/v2/invoicing/invoices/INV-1/send" },
        async () => {
          throw failure;
        },
      ),
    ).rejects.toBe(failure);
    const { getApiLogs } = await import("@/lib/api-log-store");
    const [stored] = await getApiLogs(5);
    expect(stored).toMatchObject({
      path: "/v2/invoicing/invoices/INV-1/send",
      status: 0,
      responseBody: "handler exploded",
      origin: "dashboard",
    });
  });

  it("broadcasts an MCP tool's row to open tabs, and not a dashboard action's", async () => {
    // The clicking tab re-renders through the action's own revalidation, and
    // per-row mutations do not broadcast (refreshDashboard, #24); an agent's
    // call has no tab of its own, so the broadcast is how a page learns of it.
    const { recordedEmulatorCall } = await import("@/lib/api-log-record");
    const { withCallOrigin } = await import("@/lib/call-origin");
    const { eventBus, REFRESH_UI } = await import("@/lib/event-bus");
    const refreshes = vi.fn();
    eventBus.on(REFRESH_UI, refreshes);
    try {
      const ok = async () => ({ status: 200, body: {} });
      await recordedEmulatorCall({ method: "POST", path: "/v1/a" }, ok);
      expect(refreshes).not.toHaveBeenCalled();
      await withCallOrigin("mcp", () =>
        recordedEmulatorCall({ method: "POST", path: "/v1/b" }, ok),
      );
      expect(refreshes).toHaveBeenCalledOnce();
    } finally {
      eventBus.off(REFRESH_UI, refreshes);
    }
  });
});

describe("debugIdFrom (#852)", () => {
  it("prefers the header, and parses the body only without one", async () => {
    const { debugIdFrom } = await import("@/lib/api-log-record");
    expect(debugIdFrom("from-header", '{"debug_id":"from-body"}')).toBe(
      "from-header",
    );
    expect(debugIdFrom(null, '{"debug_id":"from-body"}')).toBe("from-body");
  });

  it.each([
    ["an empty debug_id, as bodyDebugId reads it", '{"debug_id":""}'],
    ["a body that is not JSON", "<binary image/png, 12 bytes>"],
    ["an empty body", ""],
    ["a success with no debug_id", '{"id":"ORDER-1"}'],
  ])("boundary: no id for %s", async (_label, body) => {
    const { debugIdFrom } = await import("@/lib/api-log-record");
    expect(debugIdFrom("", body)).toBeUndefined();
  });
});
