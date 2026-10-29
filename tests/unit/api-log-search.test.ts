/**
 * Search and filters over recorded API calls (#354), in SQL.
 *
 * Against a real SQLite file through the real store, because the behavior is
 * the WHERE clause: which rows each filter keeps, that filters compose by
 * AND, that the search reaches every retained row rather than the newest
 * page, and that a body which is not JSON cannot turn an error-code filter
 * into a query error.
 *
 * The store is reached through `await import`, as every database test here
 * does: the throwaway data dir has to be in place before the module graph
 * gets anywhere near lib/db (tests/support/temp-data-dir.ts).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type { ApiLogEntry } from "@/lib/api-log-store";
import { CONNECTION_TEST_LOG_ID_PREFIX } from "@/lib/error-groups";
import { ORIGIN_FILTERS, type ApiLogFilter } from "@/lib/request-filters";
import { MOCK_REQUEST_ID_PREFIX } from "@/lib/sample-ids";

tempDataDir("api-log-search", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

const PAGE = { limit: 20, offset: 0 };

function recorded(over: Partial<ApiLogEntry> & { id: string }): ApiLogEntry {
  return {
    method: "POST",
    path: "/v2/checkout/orders",
    status: 201,
    durationMs: 12,
    target: "emulator",
    requestHeaders: { "content-type": "application/json" },
    requestBody: "{}",
    responseBody: "{}",
    createdAt: "2026-09-01T10:00:00.000Z",
    ...over,
  };
}

async function ids(filter: ApiLogFilter): Promise<string[]> {
  const { getApiLogPage } = await import("@/lib/api-log-store");
  const page = await getApiLogPage(filter, PAGE);
  return page.logs.map((log) => log.id);
}

/** A failed sandbox capture, a successful emulator capture, a token call. */
async function seedMixed(): Promise<void> {
  const { addApiLogs } = await import("@/lib/api-log-store");
  await addApiLogs([
    recorded({
      id: "SANDBOX-CAPTURE-422",
      path: "/v2/checkout/orders/ORDER-SEARCH-354/capture",
      status: 422,
      target: "sandbox",
      debugId: "f1b2c3d4e5f6a",
      responseBody: JSON.stringify({
        name: "UNPROCESSABLE_ENTITY",
        details: [{ issue: "INSTRUMENT_DECLINED" }],
      }),
      createdAt: "2026-09-01T10:00:03.000Z",
    }),
    recorded({
      id: "EMULATOR-CAPTURE-201",
      path: "/v2/checkout/orders/ORDER-SEARCH-354/capture",
      status: 201,
      createdAt: "2026-09-01T10:00:02.000Z",
    }),
    recorded({
      id: "TOKEN-401",
      path: "/v1/oauth2/token",
      status: 401,
      target: "sandbox",
      responseBody: JSON.stringify({ error: "invalid_client" }),
      createdAt: "2026-09-01T10:00:01.000Z",
    }),
    recorded({
      id: "NETWORK-0",
      method: "GET",
      path: "/v1/billing/plans",
      status: 0,
      responseBody: "",
      createdAt: "2026-09-01T10:00:00.000Z",
    }),
  ]);
}

beforeEach(async () => {
  const { getDb } = await import("@/lib/db");
  const db = await getDb();
  await db.batch(
    [`DELETE FROM api_log_resources`, `DELETE FROM api_logs`],
    "write",
  );
});

describe("composing filters", () => {
  it("ANDs every filter, so each one added can only take rows away", async () => {
    await seedMixed();
    expect(await ids({ status: "failed" })).toEqual([
      "SANDBOX-CAPTURE-422",
      "TOKEN-401",
      "NETWORK-0",
    ]);
    expect(await ids({ status: "failed", target: "sandbox" })).toEqual([
      "SANDBOX-CAPTURE-422",
      "TOKEN-401",
    ]);
    expect(
      await ids({ status: "failed", target: "sandbox", endpoint: "/capture" }),
    ).toEqual(["SANDBOX-CAPTURE-422"]);
    expect(
      await ids({ status: "failed", target: "sandbox", method: "GET" }),
    ).toEqual([]);
  });

  it("counts a call with no response as failed, and as nothing else", async () => {
    await seedMixed();
    expect(await ids({ status: "network" })).toEqual(["NETWORK-0"]);
    expect(await ids({ status: "5xx" })).toEqual([]);
    expect(await ids({ status: "4xx" })).toEqual([
      "SANDBOX-CAPTURE-422",
      "TOKEN-401",
    ]);
  });

  it("matches a debug id exactly, not as a prefix", async () => {
    await seedMixed();
    expect(await ids({ debugId: "f1b2c3d4e5f6a" })).toEqual([
      "SANDBOX-CAPTURE-422",
    ]);
    expect(await ids({ debugId: "f1b2c3" })).toEqual([]);
  });
});

describe("who sent the call (#1249)", () => {
  /**
   * One row per kind of sender, newest first in the order listed: the
   * developer's app (origin NULL), the API Explorer, an MCP tool, a sender a
   * later build stored that this one does not know, a seeded sample and the
   * credential test (both NULL, neither the app's), then a failed call each
   * from the app and the Explorer.
   */
  async function seedSenders(): Promise<void> {
    const { addApiLogs } = await import("@/lib/api-log-store");
    const at = (second: number) =>
      new Date(Date.UTC(2026, 8, 1, 10, 0, second)).toISOString();
    await addApiLogs([
      recorded({ id: "APP", createdAt: at(7) }),
      recorded({ id: "EXPLORER", origin: "explorer", createdAt: at(6) }),
      recorded({ id: "MCP", origin: "mcp", createdAt: at(5) }),
      recorded({ id: "LATER-SENDER", createdAt: at(4) }),
      recorded({ id: `${MOCK_REQUEST_ID_PREFIX}SENT`, createdAt: at(3) }),
      recorded({
        id: `${CONNECTION_TEST_LOG_ID_PREFIX}SENT`,
        path: "/v1/oauth2/token",
        createdAt: at(2),
      }),
      recorded({ id: "APP-FAILED", status: 422, createdAt: at(1) }),
      recorded({
        id: "EXPLORER-FAILED",
        origin: "explorer",
        status: 500,
        createdAt: at(0),
      }),
    ]);
    // A value this build has no name for, as a newer build would store it.
    // The store's writer is typed to the known senders, so set it directly.
    const { getDb } = await import("@/lib/db");
    const db = await getDb();
    await db.execute({
      sql: "UPDATE api_logs SET origin = ? WHERE id = ?",
      args: ["a-later-sender", "LATER-SENDER"],
    });
  }

  it("lists the developer's own calls only, leaving out samples and the credential test", async () => {
    await seedSenders();
    expect(await ids({ origin: "app" })).toEqual(["APP", "APP-FAILED"]);
  });

  it("lists one sender inside PayPal Emulator exactly", async () => {
    await seedSenders();
    expect(await ids({ origin: "explorer" })).toEqual([
      "EXPLORER",
      "EXPLORER-FAILED",
    ]);
    expect(await ids({ origin: "mcp" })).toEqual(["MCP"]);
    expect(await ids({ origin: "workflow" })).toEqual([]);
  });

  it("files a sender this build does not know under no filter, but keeps it unfiltered", async () => {
    await seedSenders();
    for (const origin of ORIGIN_FILTERS) {
      expect(await ids({ origin }), origin).not.toContain("LATER-SENDER");
    }
    expect(await ids({})).toContain("LATER-SENDER");
  });

  it("composes with the other filters, so the app's failed calls are one question", async () => {
    await seedSenders();
    expect(await ids({ origin: "app", status: "failed" })).toEqual([
      "APP-FAILED",
    ]);
    expect(await ids({ origin: "explorer", status: "failed" })).toEqual([
      "EXPLORER-FAILED",
    ]);
  });

  it("answers the app filter with nothing when the app has sent nothing", async () => {
    const { addApiLogs, getApiLogPage } = await import("@/lib/api-log-store");
    await addApiLogs([
      recorded({ id: "ONLY-EXPLORER", origin: "explorer" }),
      recorded({ id: `${MOCK_REQUEST_ID_PREFIX}ONLY` }),
    ]);
    expect(await getApiLogPage({ origin: "app" }, PAGE)).toEqual({
      logs: [],
      total: 0,
    });
  });
});

describe("the PayPal error code filter", () => {
  it("finds a details[].issue, a top-level name and an OAuth error, in any case", async () => {
    await seedMixed();
    expect(await ids({ errorCode: "INSTRUMENT_DECLINED" })).toEqual([
      "SANDBOX-CAPTURE-422",
    ]);
    expect(await ids({ errorCode: "unprocessable_entity" })).toEqual([
      "SANDBOX-CAPTURE-422",
    ]);
    expect(await ids({ errorCode: "INVALID_CLIENT" })).toEqual(["TOKEN-401"]);
  });

  it("matches the identifier, not a substring of it or of the prose", async () => {
    const { addApiLog } = await import("@/lib/api-log-store");
    await addApiLog(
      recorded({
        id: "PROSE",
        status: 400,
        responseBody: JSON.stringify({
          name: "INVALID_REQUEST",
          message: "INSTRUMENT_DECLINED is mentioned in prose only",
        }),
      }),
    );
    expect(await ids({ errorCode: "INSTRUMENT_DECLINED" })).toEqual([]);
    expect(await ids({ errorCode: "INVALID" })).toEqual([]);
  });

  it("answers rather than fails over bodies that are not PayPal-shaped JSON", async () => {
    const { addApiLogs } = await import("@/lib/api-log-store");
    await addApiLogs([
      // Truncated at ingest mid-string, and an HTML error page: neither
      // parses, and json_extract raises on both unless it is never reached.
      recorded({
        id: "TRUNCATED",
        status: 500,
        responseBody: '{"name":"INTERNAL_SERVER_ERROR","details":[{"iss',
      }),
      recorded({
        id: "HTML",
        status: 502,
        responseBody: "<html>INSTRUMENT_DECLINED</html>",
      }),
      // `details` as a string and as an array of strings.
      recorded({
        id: "DETAILS-STRING",
        status: 422,
        responseBody: JSON.stringify({ details: "INSTRUMENT_DECLINED" }),
      }),
      recorded({
        id: "DETAILS-SCALARS",
        status: 422,
        responseBody: JSON.stringify({ details: ["INSTRUMENT_DECLINED"] }),
      }),
    ]);
    expect(await ids({ errorCode: "INSTRUMENT_DECLINED" })).toEqual([]);
    expect(await ids({ errorCode: "INTERNAL_SERVER_ERROR" })).toEqual([]);
  });
});

describe("the free-text search", () => {
  it("reaches every retained call, not only the newest page the table shows", async () => {
    const { addApiLogs } = await import("@/lib/api-log-store");
    // 150 calls, the oldest one the only match: past the unfiltered page's
    // 100 rows and past the first page of filtered results.
    await addApiLogs(
      Array.from({ length: 150 }, (_, i) =>
        recorded({
          id: `REQ-${String(i).padStart(3, "0")}`,
          path: i === 0 ? "/v2/checkout/orders/OLDEST0000001" : "/v1/x",
          createdAt: new Date(Date.UTC(2026, 8, 1, 10, 0, i)).toISOString(),
        }),
      ),
    );
    expect(await ids({ q: "oldest0000001" })).toEqual(["REQ-000"]);
  });

  it("finds a resource id in a path, a request body or a response body", async () => {
    const { addApiLogs } = await import("@/lib/api-log-store");
    await addApiLogs([
      recorded({
        id: "IN-PATH",
        path: "/v1/payments/captures/CAP-7788/refund",
      }),
      recorded({
        id: "IN-REQUEST",
        requestBody: JSON.stringify({ capture_id: "CAP-7788" }),
      }),
      recorded({
        id: "IN-RESPONSE",
        responseBody: JSON.stringify({ id: "CAP-7788" }),
      }),
      recorded({ id: "ELSEWHERE", path: "/v1/payments/captures/CAP-0000" }),
    ]);
    expect((await ids({ q: "CAP-7788" })).sort()).toEqual([
      "IN-PATH",
      "IN-REQUEST",
      "IN-RESPONSE",
    ]);
  });

  it("cannot find a value PayPal Emulator redacted before storing the call", async () => {
    const { addApiLog } = await import("@/lib/api-log-store");
    const { redactForStorage } = await import("@/lib/redact");
    const secret = "4111111111111111";
    const bodies = redactForStorage({
      path: "/v2/checkout/orders",
      requestBody: JSON.stringify({
        payment_source: { card: { number: secret, name: "Ada Lovelace" } },
        intent: "CAPTURE",
      }),
      responseBody: "{}",
    });
    await addApiLog(recorded({ id: "CARD", ...bodies }));
    expect(await ids({ q: "CAPTURE" })).toEqual(["CARD"]);
    expect(await ids({ q: secret })).toEqual([]);
  });

  it("treats LIKE wildcards in the search as literal text", async () => {
    await seedMixed();
    expect(await ids({ q: "%" })).toEqual([]);
    expect(await ids({ endpoint: "_" })).toEqual([]);
  });
});

describe("paging a filtered list", () => {
  it("keeps the filter on every page, and the total counts all matches", async () => {
    const { addApiLogs, getApiLogPage } = await import("@/lib/api-log-store");
    await addApiLogs(
      Array.from({ length: 25 }, (_, i) =>
        recorded({
          id: `REQ-${String(i).padStart(2, "0")}`,
          status: i % 2 === 0 ? 500 : 200,
          createdAt: new Date(Date.UTC(2026, 8, 1, 10, 0, i)).toISOString(),
        }),
      ),
    );
    const first = await getApiLogPage(
      { status: "5xx" },
      { limit: 5, offset: 0 },
    );
    const third = await getApiLogPage(
      { status: "5xx" },
      { limit: 5, offset: 10 },
    );
    expect(first.total).toBe(13);
    expect(third.total).toBe(13);
    expect(
      [...first.logs, ...third.logs].every((log) => log.status === 500),
    ).toBe(true);
    expect(third.logs.map((log) => log.id)).toEqual([
      "REQ-04",
      "REQ-02",
      "REQ-00",
    ]);
  });

  // The API Requests page pages the unfiltered list through the same query
  // (#1231): an empty filter is an empty WHERE, so calls 101 onward are one
  // Next away rather than out of reach.
  it("pages the unfiltered list past the first 100, newest first", async () => {
    const { addApiLogs, getApiLogPage } = await import("@/lib/api-log-store");
    await addApiLogs(
      Array.from({ length: 150 }, (_, i) =>
        recorded({
          id: `ALL-${String(i).padStart(3, "0")}`,
          createdAt: new Date(Date.UTC(2026, 8, 1, 10, 0, i)).toISOString(),
        }),
      ),
    );
    const second = await getApiLogPage({}, { limit: 100, offset: 100 });
    expect(second.total).toBe(150);
    // Newest is ALL-149, so the 101st newest is ALL-049 and the 150th ALL-000.
    expect(second.logs.map((log) => log.id)).toEqual(
      Array.from(
        { length: 50 },
        (_, i) => `ALL-${String(49 - i).padStart(3, "0")}`,
      ),
    );

    const past = await getApiLogPage({}, { limit: 100, offset: 200 });
    expect(past).toEqual({ logs: [], total: 150 });
  });
});

describe("the time window", () => {
  it("keeps the calls recorded inside the window and drops the older ones", async () => {
    const { addApiLogs } = await import("@/lib/api-log-store");
    const minutesAgo = (minutes: number) =>
      new Date(Date.now() - minutes * 60_000).toISOString();
    await addApiLogs([
      recorded({ id: "5-MIN", createdAt: minutesAgo(5) }),
      recorded({ id: "30-MIN", createdAt: minutesAgo(30) }),
      recorded({ id: "2-DAYS", createdAt: minutesAgo(2 * 24 * 60) }),
    ]);
    expect(await ids({ since: "15m" })).toEqual(["5-MIN"]);
    expect(await ids({ since: "1h" })).toEqual(["5-MIN", "30-MIN"]);
    expect(await ids({ since: "7d" })).toEqual(["5-MIN", "30-MIN", "2-DAYS"]);
  });
});

describe("the caller's User-Agent and assertion claims (#1243)", () => {
  it("round-trip through the store, and a row without them reads back without the keys", async () => {
    const { addApiLog, getApiLogById } = await import("@/lib/api-log-store");
    await addApiLog(
      recorded({
        id: "WITH-CALLER",
        userAgent: "PayPal-Node-SDK/1.0",
        authAssertion: { alg: "none", signed: false, payer_id: "P1" },
      }),
    );
    await addApiLog(recorded({ id: "WITHOUT-CALLER" }));

    expect(await getApiLogById("WITH-CALLER")).toMatchObject({
      userAgent: "PayPal-Node-SDK/1.0",
      authAssertion: { alg: "none", signed: false, payer_id: "P1" },
    });
    const without = await getApiLogById("WITHOUT-CALLER");
    expect(without).toBeDefined();
    expect(without).not.toHaveProperty("userAgent");
    expect(without).not.toHaveProperty("authAssertion");
  });
});
