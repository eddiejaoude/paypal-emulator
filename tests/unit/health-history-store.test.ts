/**
 * The health history (#353) against a real SQLite file, written by the real
 * writers: the recording proxy route and the webhook store.
 *
 * What the issue's acceptance criteria ask, each as a case below:
 *
 *   • a deliberate run of failing calls moves the metric for their class, and
 *     the link from that count lists exactly those calls;
 *   • a webhook handler answering non-2xx is counted against the handler and
 *     nowhere near the API calls;
 *   • the latency percentiles read the round trip the proxy already records
 *     on the row, and a call with no round trip adds no latency at all;
 *   • retention is bounded: a bucket past it is gone after the next write.
 *
 * Plus the two rules that make the counts trustworthy: a held delivery is
 * counted once, when it settles, in the bucket it arrived in; and a seeded
 * sample is never counted, the exclusion lib/webhook-health.ts makes.
 *
 * `fetch` is stubbed, so the proxy's target is a function and no request
 * leaves the process. The route and the stores are reached through `await
 * import`, as every database test here does: the throwaway data dir has to be
 * in place before the module graph reaches lib/db
 * (tests/support/temp-data-dir.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { tempDataDir, TEST_PROFILE_ID } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import type { ReceivedEvent } from "@/lib/webhook-store";
import { MOCK_EVENT_ID_PREFIX } from "@/lib/sample-ids";
import {
  bucketStart,
  HEALTH_BUCKET_MS,
  HEALTH_RETENTION_MS,
  latencyBin,
} from "@/lib/health-history";

tempDataDir("health-history-store", {
  environment: "offline",
  credentials: true,
  noForwardUrl: true,
});

let fetchMock: Mock;

beforeEach(async () => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const { getDb } = await import("@/lib/db");
  const db = await getDb();
  await db.batch(
    [
      "DELETE FROM health_buckets",
      "DELETE FROM api_logs",
      "DELETE FROM api_log_resources",
      "DELETE FROM webhook_events",
    ],
    "write",
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function history(window: "1h" | "24h" = "1h") {
  const { getHealthHistory } = await import("@/lib/health-history-store");
  return getHealthHistory(window);
}

async function proxy(
  path: string,
  { method = "GET", ...init }: RequestInit = {},
): Promise<Response> {
  const route = await import("@/app/api/paypal/[...path]/route");
  const request = loopbackRequest(`/api/paypal/${path}`, method, init);
  return method === "POST" ? route.POST(request) : route.GET(request);
}

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function delivery(
  over: Partial<ReceivedEvent> & { id: string },
): ReceivedEvent {
  return {
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: new Date().toISOString(),
    headers: {},
    rawBody: JSON.stringify({ id: `WH-${over.id}` }),
    forwarded: false,
    attempts: [],
    verification: "paypal-emulator-signed",
    origin: "local",
    forwardBlockReason: null,
    ...over,
  };
}

describe("API calls through the proxy", () => {
  it("counts a run of failing calls in their class and links to exactly those calls", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("MISSING")
        ? answer(404, { name: "RESOURCE_NOT_FOUND", message: "Not found" })
        : answer(200, { id: "ORDER-OK", status: "CREATED" }),
    );
    for (const id of ["MISSING-1", "MISSING-2", "MISSING-3", "ORDER-OK"]) {
      expect((await proxy(`v2/checkout/orders/${id}`)).status).toBe(
        id === "ORDER-OK" ? 200 : 404,
      );
    }

    const { metrics, ranges } = await history();
    expect(metrics.api.current).toEqual({ "not-found": 3, success: 1 });
    // A webhook-side metric is untouched by API traffic.
    expect(metrics.handler.current).toEqual({});

    const { getApiLogPage } = await import("@/lib/api-log-store");
    const page = await getApiLogPage(
      { health: "api:not-found", ...ranges.current },
      { limit: 20, offset: 0 },
    );
    expect(page.total).toBe(3);
    expect(page.logs.map((log) => log.path).sort()).toEqual([
      "/v2/checkout/orders/MISSING-1",
      "/v2/checkout/orders/MISSING-2",
      "/v2/checkout/orders/MISSING-3",
    ]);

    // The count composes with the Requests page's other filters (#354): a
    // search inside it narrows it to the calls that match both.
    const narrowed = await getApiLogPage(
      { q: "MISSING-2", health: "api:not-found", ...ranges.current },
      { limit: 20, offset: 0 },
    );
    expect(narrowed.logs.map((log) => log.path)).toEqual([
      "/v2/checkout/orders/MISSING-2",
    ]);

    // The window is the count's own: the window before lists nothing.
    const before = await getApiLogPage(
      { health: "api:not-found", ...ranges.previous },
      { limit: 20, offset: 0 },
    );
    expect(before.total).toBe(0);
  });

  it("reads latency from the round trip recorded on the row, and none for a call PayPal Emulator answered itself", async () => {
    fetchMock.mockResolvedValue(answer(200, { id: "ORDER-OK" }));
    await proxy("v2/checkout/orders/ORDER-OK");
    // Over the proxy's body limit: refused by PayPal Emulator, never sent anywhere.
    const refused = await proxy("v2/checkout/orders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(1_000_001),
    });
    expect(refused.status).toBe(413);

    const { metrics } = await history();
    expect(metrics.api.current).toEqual({
      success: 1,
      "paypal-emulator-refusal": 1,
    });
    const { getApiLogs } = await import("@/lib/api-log-store");
    const answered = (await getApiLogs(10)).find((log) => log.status === 200);
    expect(metrics["api-latency"].current).toEqual({
      [latencyBin(answered?.durationMs ?? -1)]: 1,
    });
  });

  it("leaves a call PayPal Emulator sent itself out of the counts and the calls behind them", async () => {
    // #1052: an API Explorer send, a replay, a workflow run, a Test Lab
    // scenario and the example store all go through this same proxy, and
    // none of them is the developer's app. Each is still recorded, so the
    // log can show it; none is counted or listed as the app's.
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("MISSING")
        ? answer(404, { name: "RESOURCE_NOT_FOUND", message: "Not found" })
        : answer(200, { id: "ORDER-OK", status: "CREATED" }),
    );
    const origins = [
      "explorer",
      "replay",
      "workflow",
      "test-lab",
      "example-store",
    ];
    for (const origin of origins) {
      await proxy(`v2/checkout/orders/MISSING-${origin}`, {
        headers: { "x-paypal-emulator-origin": origin },
      });
    }
    await proxy("v2/checkout/orders/ORDER-OK", {
      headers: { "x-paypal-emulator-origin": "explorer" },
    });
    // The developer's app, for contrast: no header at all.
    await proxy("v2/checkout/orders/MISSING-APP");

    const { metrics, ranges } = await history();
    // The app's one call, and nothing PayPal Emulator sent: no failures, no success,
    // and one latency sample (the app's round trip) rather than seven.
    expect(metrics.api.current).toEqual({ "not-found": 1 });
    expect(
      Object.values(metrics["api-latency"].current).reduce(
        (sum, count) => sum + (count ?? 0),
        0,
      ),
    ).toBe(1);

    // The log still holds all seven, each marked with its sender.
    const { getApiLogPage, getApiLogs } = await import("@/lib/api-log-store");
    const logs = await getApiLogs(20);
    expect(logs).toHaveLength(7);
    expect(
      logs
        .map((log) => log.origin)
        .filter((origin) => origin !== undefined)
        .sort(),
    ).toEqual([...origins, "explorer"].sort());

    // And the calls behind each count are the app's alone.
    for (const outcome of ["not-found", "success", "all"] as const) {
      const page = await getApiLogPage(
        { health: `api:${outcome}`, ...ranges.current },
        { limit: 20, offset: 0 },
      );
      expect(
        page.logs.map((log) => log.path),
        outcome,
      ).toEqual(
        outcome === "success" ? [] : ["/v2/checkout/orders/MISSING-APP"],
      );
    }
  });

  it("lists every retained call in the window, past the log's cap, when a journey holds them", async () => {
    // A recording's calls are exempt from the log's 500-row cap
    // (pruneApiLogs), so one window can hold more rows than the cap plus a
    // trim's overshoot. Every one of them is still in the table, so the
    // list behind a count has to name every one.
    const held = 600;
    const { getDb } = await import("@/lib/db");
    const db = await getDb();
    await db.execute({
      sql: `INSERT INTO journeys
              (id, recording_id, source, mode, status, started_at)
            VALUES ('J-HEALTH-HELD', 'rec-health-held', 'app', 'offline',
                    'recording', ?)`,
      args: [new Date().toISOString()],
    });
    // Written in one statement: what these rows are for is being numerous
    // and inside the window, and 600 trips through the proxy are scenery.
    await db.execute({
      sql: `INSERT INTO api_logs
              (id, method, path, status, duration_ms, target, request_headers,
               request_body, response_body, created_at, session_id)
            WITH RECURSIVE held(i) AS (
              SELECT 1 UNION ALL SELECT i + 1 FROM held WHERE i < ?
            )
            SELECT printf('REQ-HELD-%03d', i), 'GET', '/v2/checkout/orders',
                   200, 1, 'emulator', '{}', '', '',
                   strftime('%Y-%m-%dT%H:%M:%fZ', ?, printf('-%d seconds', i)),
                   'rec-health-held'
              FROM held`,
      args: [held, new Date().toISOString()],
    });

    const { ranges } = await history();
    const { getApiLogPage } = await import("@/lib/api-log-store");
    const page = await getApiLogPage(
      { health: "api:success", ...ranges.current },
      { limit: 20, offset: 0 },
    );
    expect(page.total).toBe(held);
    // The last page reaches the oldest call, not a row the read cut off.
    const last = await getApiLogPage(
      { health: "api:success", ...ranges.current },
      { limit: 20, offset: held - 1 },
    );
    expect(last.logs.map((log) => log.id)).toEqual([`REQ-HELD-${held}`]);
  });
});

describe("webhook deliveries", () => {
  it("counts a handler's 500 against the handler, not against the API", async () => {
    const store = await import("@/lib/webhook-store");
    expect(await store.addEventIfNew(delivery({ id: "WH-HANDLER-500" }))).toBe(
      true,
    );
    await store.addAttempt("WH-HANDLER-500", {
      timestamp: new Date().toISOString(),
      targetUrl: "http://127.0.0.1:9/hook",
      status: 500,
      latencyMs: 12,
    });

    const { metrics, ranges } = await history();
    expect(metrics.handler.current).toEqual({ "5xx": 1 });
    expect(metrics.verification.current).toEqual({
      "paypal-emulator-signed": 1,
    });
    expect(metrics["forward-policy"].current).toEqual({ allowed: 1 });
    expect(metrics.api.current).toEqual({});

    const listed = await store.getEventsForHealth(
      { metric: "handler", outcome: "5xx", range: ranges.current },
      { limit: 20, offset: 0 },
    );
    expect(listed.events.map((event) => event.id)).toEqual(["WH-HANDLER-500"]);
    const accepted = await store.getEventsForHealth(
      { metric: "handler", outcome: "2xx", range: ranges.current },
      { limit: 20, offset: 0 },
    );
    expect(accepted.total).toBe(0);
  });

  it("counts a held delivery once, when it settles, in the bucket it arrived in", async () => {
    const store = await import("@/lib/webhook-store");
    // Ninety minutes ago is inside the window BEFORE the last hour.
    const receivedAt = new Date(Date.now() - 90 * 60_000).toISOString();
    await store.addEventIfNew(
      delivery({
        id: "WH-HELD",
        receivedAt,
        origin: "tunnel",
        verification: "verification-pending",
        forwardBlockReason: "verification-pending",
      }),
    );
    expect((await history()).metrics.verification).toEqual({
      current: {},
      previous: {},
    });

    const next = { verification: "verified", blockReason: null } as const;
    expect(await store.resolvePendingVerification("WH-HELD", next)).toBe(true);
    // A second settlement is refused, and counts nothing.
    expect(await store.resolvePendingVerification("WH-HELD", next)).toBe(false);

    const { metrics, ranges } = await history();
    expect(metrics.verification).toEqual({
      current: {},
      previous: { verified: 1 },
    });
    const listed = await store.getEventsForHealth(
      { metric: "verification", outcome: "verified", range: ranges.previous },
      { limit: 20, offset: 0 },
    );
    expect(listed.events.map((event) => event.id)).toEqual(["WH-HELD"]);
  });

  it("never counts a seeded sample delivery", async () => {
    const store = await import("@/lib/webhook-store");
    const id = `${MOCK_EVENT_ID_PREFIX}HEALTH`;
    await store.addEvent(
      delivery({
        id,
        attempts: [
          {
            timestamp: new Date().toISOString(),
            targetUrl: "http://127.0.0.1:9/hook",
            status: 500,
            latencyMs: 3,
          },
        ],
      }),
    );
    await store.addAttempt(id, {
      timestamp: new Date().toISOString(),
      targetUrl: "http://127.0.0.1:9/hook",
      status: null,
      latencyMs: 5000,
    });

    const { metrics } = await history();
    expect(metrics.handler.current).toEqual({});
    expect(metrics.verification.current).toEqual({});
  });
});

describe("storage", () => {
  it("deletes buckets past retention on the next write, and keeps the one on the line", async () => {
    const { getDb } = await import("@/lib/db");
    const { recordHealthSamples } = await import("@/lib/health-history-store");
    const now = Date.now();
    const oldest = bucketStart(now - HEALTH_RETENTION_MS);
    const expired = bucketStart(now - HEALTH_RETENTION_MS - HEALTH_BUCKET_MS);
    const db = await getDb();
    for (const bucket of [oldest, expired]) {
      await db.execute({
        sql: `INSERT INTO health_buckets (bucket_start, metric, outcome, count)
              VALUES (?, 'api', 'success', 1)`,
        args: [bucket],
      });
    }

    await recordHealthSamples(
      [{ metric: "api", outcome: "success", at: new Date(now).toISOString() }],
      now,
    );

    const left = await db.execute(
      `SELECT bucket_start FROM health_buckets ORDER BY bucket_start`,
    );
    expect(left.rows.map((row) => String(row.bucket_start))).toEqual([
      oldest,
      bucketStart(now),
    ]);
  });

  it("keeps each environment's history in its own file", async () => {
    const { withDbEnv } = await import("@/lib/db");
    const { recordHealthSamples } = await import("@/lib/health-history-store");
    await recordHealthSamples([
      { metric: "api", outcome: "server", at: new Date().toISOString() },
    ]);

    expect((await history()).metrics.api.current).toEqual({ server: 1 });
    const sandbox = await withDbEnv({ sandbox: TEST_PROFILE_ID }, () =>
      history(),
    );
    expect(sandbox.metrics.api.current).toEqual({});
  });

  it("is emptied by a factory reset", async () => {
    const { recordHealthSamples } = await import("@/lib/health-history-store");
    const { resetAllPayPalEmulatorData } = await import("@/lib/sync-store");
    await recordHealthSamples([
      { metric: "handler", outcome: "2xx", at: new Date().toISOString() },
    ]);
    await resetAllPayPalEmulatorData();
    expect((await history()).metrics.handler.current).toEqual({});
  });
});
