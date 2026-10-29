/**
 * The answer headers the recording proxy stores on each API Requests row
 * (#1220), against the real emulator and a real SQLite file.
 *
 * `fetch` is stubbed only to hand the proxy's forward to the REAL emulator
 * route, the way tests/unit/emulator-journeys.test.ts does, so the `.29`
 * rate limit and the idempotent replay are the emulator's own answers, and
 * the row read back is the one the Requests page renders. One forward is
 * failed on purpose, for the proxy's own 502.
 *
 * The cassette outcomes are pinned beside the rest of the cassette paths in
 * tests/unit/cassette-proxy.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import type * as ProxyRoute from "@/app/api/paypal/[...path]/route";
import type * as EmulatorRoute from "@/app/api/mock/[...path]/route";
import type * as ApiLogStore from "@/lib/api-log-store";
import { LOG_ID_HEADER } from "@/lib/proxy-headers";

tempDataDir("proxy-response-headers", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let proxy: typeof ProxyRoute;
let emulator: typeof EmulatorRoute;
let logs: typeof ApiLogStore;
let bearer: string;
/** A forward path the stub refuses to carry, for the proxy's 502. */
const UNREACHABLE = "/v1/notifications/webhooks-events/UNREACHABLE";

// Deferred: the data directory above has to be in place before the module
// graph reaches lib/db (tests/support/temp-data-dir.ts).
beforeAll(async () => {
  proxy = await import("@/app/api/paypal/[...path]/route");
  emulator = await import("@/app/api/mock/[...path]/route");
  logs = await import("@/lib/api-log-store");
  const { issueToken } = await import("@/lib/emulator/auth");
  bearer = `Bearer ${issueToken().accessToken}`;
  const { getApiBase } = await import("@/lib/env");
  const base = await getApiBase();

  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes(UNREACHABLE)) {
        throw new TypeError("fetch failed: ECONNREFUSED");
      }
      if (!url.startsWith(`${base}/`)) {
        throw new Error(`Nothing in this suite answers ${url}`);
      }
      const method = (init.method ?? "GET").toUpperCase();
      const headers = new Headers(init.headers);
      headers.set("host", new URL(url).host);
      const request = new Request(url, {
        method,
        headers,
        ...(init.body ? { body: init.body } : {}),
      });
      return method === "POST" ? emulator.POST(request) : emulator.GET(request);
    },
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/** Create and buyer-approve an order straight on the emulator. */
async function approvedOrder(amount: string): Promise<string> {
  const created = await emulator.POST(
    loopbackRequest("/api/mock/v2/checkout/orders", "POST", {
      headers: { authorization: bearer, "content-type": "application/json" },
      body: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: amount } }],
      }),
    }),
  );
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const approved = await emulator.GET(
    loopbackRequest(`/api/mock/approve?token=${id}`),
  );
  expect(approved.status).toBe(200);
  return id;
}

/** Capture through the recording proxy; resolves to the row it wrote. */
async function proxiedCapture(
  orderId: string,
  headers: Record<string, string> = {},
): Promise<{ res: Response; row: ApiLogStore.ApiLogEntry | undefined }> {
  const res = await proxy.POST(
    loopbackRequest(
      `/api/paypal/v2/checkout/orders/${orderId}/capture`,
      "POST",
      {
        headers: {
          authorization: bearer,
          "content-type": "application/json",
          ...headers,
        },
      },
    ),
  );
  const row = await logs.getApiLogById(res.headers.get(LOG_ID_HEADER) ?? "");
  return { res, row };
}

describe("the answer headers on an API Requests row", () => {
  it("stores the Retry-After of a .29 capture's 429", async () => {
    const { res, row } = await proxiedCapture(await approvedOrder("10.29"));

    expect(res.status).toBe(429);
    expect(row?.status).toBe(429);
    expect(row?.responseHeaders?.["retry-after"]).toBe("1");
    expect(row?.responseHeaders?.["content-type"]).toContain(
      "application/json",
    );
  });

  it("passes the emulator's Paypal-Debug-Id back and stores it on the row (#852)", async () => {
    const orderId = await approvedOrder("11.29");
    const limited = await proxiedCapture(orderId);
    const { debug_id: bodyId } = (await limited.res.json()) as {
      debug_id: string;
    };
    const captured = await proxiedCapture(orderId);

    // The error: header, body, stored header and the row's debug id agree.
    expect(limited.res.status).toBe(429);
    expect(limited.res.headers.get("paypal-debug-id")).toBe(bodyId);
    expect(limited.row?.responseHeaders?.["paypal-debug-id"]).toBe(bodyId);
    expect(limited.row?.debugId).toBe(bodyId);

    // The success has no debug_id in its body, so the header is the only
    // place the row's id can have come from.
    const successId = captured.res.headers.get("paypal-debug-id");
    expect(captured.res.status).toBe(201);
    expect(successId).toMatch(/^mock-/);
    expect(captured.row?.responseHeaders?.["paypal-debug-id"]).toBe(successId);
    expect(captured.row?.debugId).toBe(successId);
  });

  it("stores the idempotent-replay marker on a replayed PayPal-Request-Id", async () => {
    const orderId = await approvedOrder("10.00");
    const requestId = `idem-1220-${Date.now()}`;
    const first = await proxiedCapture(orderId, {
      "paypal-request-id": requestId,
    });
    const replay = await proxiedCapture(orderId, {
      "paypal-request-id": requestId,
    });

    expect(first.res.status).toBe(201);
    expect(
      first.row?.responseHeaders?.["x-paypal-emulator-idempotent-replay"],
    ).toBeUndefined();
    expect(replay.res.headers.get("x-paypal-emulator-idempotent-replay")).toBe(
      "1",
    );
    expect(
      replay.row?.responseHeaders?.["x-paypal-emulator-idempotent-replay"],
    ).toBe("1");
  });

  it("stores no headers for the proxy's own 502", async () => {
    const res = await proxy.GET(
      loopbackRequest(`/api/paypal${UNREACHABLE}`, "GET", {
        headers: { authorization: bearer },
      }),
    );
    const row = await logs.getApiLogById(res.headers.get(LOG_ID_HEADER) ?? "");

    expect(res.status).toBe(502);
    expect(row?.status).toBe(0);
    expect(row?.responseHeaders).toEqual({});
  });

  it("never stores the log id header, which names the row itself", async () => {
    for (const row of await logs.getApiLogs(50)) {
      expect(row.responseHeaders).toBeDefined();
      expect(Object.keys(row.responseHeaders ?? {})).not.toContain(
        LOG_ID_HEADER,
      );
    }
  });
});
