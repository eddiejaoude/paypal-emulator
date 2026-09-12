/**
 * Correlating recorded calls with the resources they named, in SQL.
 *
 * Runs against a real SQLite file through the real store functions, because
 * every behaviour here lives in the schema and the queries rather than in
 * TypeScript: what the `request_id` column holds when no header was sent,
 * what a lookup answers when two rows share an id, and what an existing data
 * directory does when it meets this build for the first time.
 *
 * The failures these cases are shaped against:
 *
 *   • a lookup that answers with THE call for an id, silently picking one of
 *     several — an attempt and its retry share a PayPal-Request-Id, and a
 *     create and its capture share an order id;
 *   • a placeholder written where no header arrived, which a later lookup
 *     then matches on;
 *   • a link that outlives the call it points at;
 *   • a migration that touches data it has nothing to say about.
 *
 * The store is reached through `await import`, as every database test here
 * does: the throwaway data dir has to be in place before the module graph
 * gets anywhere near lib/db (tests/support/temp-data-dir.ts).
 */
import { describe, expect, it } from "vitest";
import { createClient } from "@libsql/client";
import { join } from "node:path";
import { tempDataDir } from "../support/temp-data-dir";
import { at } from "../support/at";
import type { ApiLogEntry } from "@/lib/api-log-store";
import {
  MOCK_REQUEST_ID_PREFIX,
  SAMPLE_CAPTURES,
  SAMPLE_ORDERS,
  SAMPLE_TRANSACTIONS,
} from "@/lib/sample-ids";

const dir = tempDataDir("api-log-correlation", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

/** The request id the retry pair below is sent under. */
const RETRY_REQUEST_ID = "e2e-order-retry-1";

function recorded(over: Partial<ApiLogEntry> & { id: string }): ApiLogEntry {
  return {
    method: "POST",
    path: "/v2/checkout/orders",
    status: 201,
    durationMs: 42,
    target: "emulator",
    requestHeaders: { "content-type": "application/json" },
    requestBody: "{}",
    responseBody: "{}",
    createdAt: "2026-09-01T10:00:00.000Z",
    ...over,
  };
}

/** The create, the failed capture and the capture that worked — one order. */
async function seedOrderSession(): Promise<void> {
  const { addApiLog } = await import("@/lib/api-log-store");
  await addApiLog(
    recorded({
      id: "REQ-CREATE-429",
      status: 429,
      requestId: RETRY_REQUEST_ID,
      responseBody: JSON.stringify({ name: "RATE_LIMIT_REACHED" }),
      createdAt: "2026-09-01T10:00:00.000Z",
    }),
  );
  await addApiLog(
    recorded({
      id: "REQ-CREATE-201",
      requestId: RETRY_REQUEST_ID,
      responseBody: JSON.stringify({ id: SAMPLE_ORDERS.chenCaptured }),
      createdAt: "2026-09-01T10:00:01.000Z",
    }),
  );
  await addApiLog(
    recorded({
      id: "REQ-CAPTURE-201",
      path: `/v2/checkout/orders/${SAMPLE_ORDERS.chenCaptured}/capture`,
      responseBody: JSON.stringify({
        id: SAMPLE_ORDERS.chenCaptured,
        purchase_units: [
          { payments: { captures: [{ id: SAMPLE_CAPTURES.chenCaptured }] } },
        ],
      }),
      createdAt: "2026-09-01T10:00:02.000Z",
    }),
  );
}

describe("the PayPal-Request-Id a call carried", () => {
  it("stores the header it was sent, and nothing when it was sent none", async () => {
    const { addApiLog, getApiLogs } = await import("@/lib/api-log-store");
    await addApiLog(recorded({ id: "REQ-WITH-ID", requestId: "abc-123" }));
    await addApiLog(recorded({ id: "REQ-WITHOUT-ID" }));

    const logs = await getApiLogs(10);
    const byId = new Map(logs.map((log) => [log.id, log]));
    expect(byId.get("REQ-WITH-ID")?.requestId).toBe("abc-123");
    // Absent, not "none", not "unknown", not the empty string: a placeholder
    // is a value the lookup below would match on.
    expect(byId.get("REQ-WITHOUT-ID")?.requestId).toBeUndefined();

    const { getDb } = await import("@/lib/db");
    const db = await getDb();
    const stored = await db.execute({
      sql: `SELECT request_id FROM api_logs WHERE id = ?`,
      args: ["REQ-WITHOUT-ID"],
    });
    expect(at(stored.rows, 0).request_id).toBeNull();
  });

  it("answers a request id lookup with every call that carried it", async () => {
    // The attempt and its retry, newest first. A lookup that returned one row
    // would be picking the retry and calling it the answer.
    const { getApiLogPage } = await import("@/lib/api-log-store");
    await seedOrderSession();

    const page = await getApiLogPage(
      { by: "requestId", value: RETRY_REQUEST_ID },
      { limit: 20, offset: 0 },
    );
    expect(page.total).toBe(2);
    expect(page.logs.map((log) => log.id)).toEqual([
      "REQ-CREATE-201",
      "REQ-CREATE-429",
    ]);
    // Both outcomes are on screen: that is the whole point of the pair.
    expect(page.logs.map((log) => log.status)).toEqual([201, 429]);
  });

  it("never reaches a call that carried no request id", async () => {
    const { addApiLog, getApiLogPage } = await import("@/lib/api-log-store");
    await addApiLog(recorded({ id: "REQ-NO-HEADER" }));

    // An empty filter value is not a filter on the empty string.
    for (const value of ["", "   ", "null"]) {
      const page = await getApiLogPage(
        { by: "requestId", value },
        { limit: 20, offset: 0 },
      );
      expect(page.logs.map((log) => log.id)).not.toContain("REQ-NO-HEADER");
      expect(page.total).toBe(0);
    }
  });
});

describe("the calls that named a resource", () => {
  it("returns every call that named the id, newest first, with the total", async () => {
    // Three calls, one order: the create that succeeded and the capture name
    // it, the rate-limited create does not (its answer carries no id at all).
    const { countApiLogsForResource, getApiLogPage } =
      await import("@/lib/api-log-store");
    await seedOrderSession();

    const page = await getApiLogPage(
      { by: "resource", value: SAMPLE_ORDERS.chenCaptured },
      { limit: 20, offset: 0 },
    );
    expect(page.logs.map((log) => log.id)).toEqual([
      "REQ-CAPTURE-201",
      "REQ-CREATE-201",
    ]);
    expect(page.total).toBe(2);
    expect(await countApiLogsForResource(SAMPLE_ORDERS.chenCaptured)).toBe(2);
  });

  it("paginates on the server rather than handing back the whole match", async () => {
    const { getApiLogPage } = await import("@/lib/api-log-store");
    await seedOrderSession();

    const first = await getApiLogPage(
      { by: "resource", value: SAMPLE_ORDERS.chenCaptured },
      { limit: 1, offset: 0 },
    );
    const second = await getApiLogPage(
      { by: "resource", value: SAMPLE_ORDERS.chenCaptured },
      { limit: 1, offset: 1 },
    );
    expect(first.logs.map((log) => log.id)).toEqual(["REQ-CAPTURE-201"]);
    expect(second.logs.map((log) => log.id)).toEqual(["REQ-CREATE-201"]);
    // The count is the match, not the page: the pager needs it to exist.
    expect(first.total).toBe(2);
    expect(second.total).toBe(2);
  });

  it("says nothing matched rather than showing an unfiltered list", async () => {
    const { countApiLogsForResource, getApiLogPage } =
      await import("@/lib/api-log-store");
    await seedOrderSession();

    const page = await getApiLogPage(
      { by: "resource", value: SAMPLE_ORDERS.euro },
      { limit: 20, offset: 0 },
    );
    expect(page.logs).toEqual([]);
    expect(page.total).toBe(0);
    expect(await countApiLogsForResource(SAMPLE_ORDERS.euro)).toBe(0);
  });

  it("records where each id was found, so the link can be inspected", async () => {
    const { getResourceRefsForLogs } = await import("@/lib/api-log-store");
    await seedOrderSession();

    const refs = await getResourceRefsForLogs([
      "REQ-CAPTURE-201",
      "REQ-CREATE-201",
      "REQ-CREATE-429",
    ]);
    expect(refs["REQ-CAPTURE-201"]).toEqual([
      { id: SAMPLE_ORDERS.chenCaptured, kind: "order", source: "path" },
      {
        id: SAMPLE_CAPTURES.chenCaptured,
        kind: "capture",
        source: "response",
      },
    ]);
    expect(refs["REQ-CREATE-201"]).toEqual([
      { id: SAMPLE_ORDERS.chenCaptured, kind: "order", source: "response" },
    ]);
    // The 429 named nothing, and is absent rather than present and empty:
    // "no id in this call" is what the page says for a missing key.
    expect(refs["REQ-CREATE-429"]).toBeUndefined();
    expect(await getResourceRefsForLogs([])).toEqual({});
  });

  it("keeps an order and a reported transaction as two different records", async () => {
    // The reporting call reports an ODR reference to the same order the
    // Orders v2 calls created. Neither list may leak into the other.
    const { addApiLog, getApiLogPage } = await import("@/lib/api-log-store");
    await seedOrderSession();
    await addApiLog(
      recorded({
        id: "REQ-REPORTING",
        method: "GET",
        path: "/v1/reporting/transactions?start_date=2026-09-01",
        status: 200,
        responseBody: JSON.stringify({
          transaction_details: [
            {
              transaction_info: {
                transaction_id: SAMPLE_TRANSACTIONS.completed,
                paypal_reference_id: SAMPLE_ORDERS.chenCaptured,
                paypal_reference_id_type: "ODR",
              },
            },
          ],
        }),
        createdAt: "2026-09-01T10:00:03.000Z",
      }),
    );

    const order = await getApiLogPage(
      { by: "resource", value: SAMPLE_ORDERS.chenCaptured },
      { limit: 20, offset: 0 },
    );
    const transaction = await getApiLogPage(
      { by: "resource", value: SAMPLE_TRANSACTIONS.completed },
      { limit: 20, offset: 0 },
    );
    // The reporting call is NOT on the order's list, even though its body
    // names the order.
    expect(order.logs.map((log) => log.id)).toEqual([
      "REQ-CAPTURE-201",
      "REQ-CREATE-201",
    ]);
    expect(transaction.logs.map((log) => log.id)).toEqual(["REQ-REPORTING"]);

    const { getResourceRefsForLogs } = await import("@/lib/api-log-store");
    const refs = await getResourceRefsForLogs(["REQ-REPORTING"]);
    expect(refs["REQ-REPORTING"]).toEqual([
      {
        id: SAMPLE_TRANSACTIONS.completed,
        kind: "transaction",
        source: "response",
      },
    ]);
  });

  it("lists a resource's calls without reading their bodies", async () => {
    const { getApiLogSummariesForResource } =
      await import("@/lib/api-log-store");
    await seedOrderSession();

    const calls = await getApiLogSummariesForResource(
      SAMPLE_ORDERS.chenCaptured,
      5,
    );
    expect(calls.map((call) => call.id)).toEqual([
      "REQ-CAPTURE-201",
      "REQ-CREATE-201",
    ]);
    expect(at(calls, 0).method).toBe("POST");
    expect(at(calls, 0).path).toBe(
      `/v2/checkout/orders/${SAMPLE_ORDERS.chenCaptured}/capture`,
    );
    expect(at(calls, 1).requestId).toBe(RETRY_REQUEST_ID);
    // The limit is a bound, not advice.
    expect(
      await getApiLogSummariesForResource(SAMPLE_ORDERS.chenCaptured, 1),
    ).toHaveLength(1);
  });

  it("drops a resource link when the call it points at is deleted", async () => {
    // The sample sweep deletes seeded rows on the first real sync. A link
    // left behind would put a timeline entry on a call that no longer
    // exists, and SQLite enforces no foreign key here.
    const { addApiLog, clearSampleApiLogs, countApiLogsForResource } =
      await import("@/lib/api-log-store");
    await addApiLog(
      recorded({
        id: `${MOCK_REQUEST_ID_PREFIX}901`,
        path: `/v2/checkout/orders/${SAMPLE_ORDERS.obiPending}`,
        responseBody: JSON.stringify({ id: SAMPLE_ORDERS.obiPending }),
      }),
    );
    expect(await countApiLogsForResource(SAMPLE_ORDERS.obiPending)).toBe(1);

    await clearSampleApiLogs();
    expect(await countApiLogsForResource(SAMPLE_ORDERS.obiPending)).toBe(0);
  });
});

describe("a data directory written before this build", () => {
  it("opens, keeps its rows, and gains the column and the links empty", async () => {
    // The api_logs table exactly as it was: eleven columns, no request id,
    // and no link table beside it.
    const legacy = createClient({ url: `file:${join(dir, "legacy.db")}` });
    await legacy.batch(
      [
        `CREATE TABLE api_logs (
          id               TEXT PRIMARY KEY,
          method           TEXT NOT NULL,
          path             TEXT NOT NULL,
          status           INTEGER NOT NULL,
          duration_ms      INTEGER NOT NULL,
          target           TEXT NOT NULL DEFAULT 'emulator',
          debug_id         TEXT,
          request_headers  TEXT NOT NULL DEFAULT '{}',
          request_body     TEXT NOT NULL DEFAULT '',
          response_body    TEXT NOT NULL DEFAULT '',
          created_at       TEXT NOT NULL
        )`,
        `INSERT INTO api_logs
           (id, method, path, status, duration_ms, target, debug_id,
            created_at)
         VALUES ('REQ-OLD-1', 'POST',
                 '/v2/checkout/orders/${SAMPLE_ORDERS.chenCaptured}/capture',
                 201, 58, 'sandbox', 'mock-OLD1',
                 '2026-08-01T09:00:00.000Z')`,
      ],
      "write",
    );

    const { ensureSchema } = await import("@/lib/db");
    await ensureSchema(legacy);

    const rows = await legacy.execute(`SELECT * FROM api_logs`);
    expect(rows.rows).toHaveLength(1);
    const row = at(rows.rows, 0);
    // The row is untouched, and its new column is empty: there is nothing to
    // backfill a header from, so nothing is invented.
    expect(row.debug_id).toBe("mock-OLD1");
    expect(row.target).toBe("sandbox");
    expect(row.created_at).toBe("2026-08-01T09:00:00.000Z");
    expect(row.request_id).toBeNull();

    // No backfill of the links either. The path of the row above DOES name an
    // order, so a migration that decided to be helpful would have written one
    // here, and this is the assertion that catches it.
    const links = await legacy.execute(
      `SELECT COUNT(*) AS count FROM api_log_resources`,
    );
    expect(Number(at(links.rows, 0).count)).toBe(0);

    // Both lookups have their index, created after the ALTER for the reason
    // idx_st_txn_id is: on a legacy file the column does not exist until the
    // ALTER has run, and a CREATE INDEX inside the schema batch would fail
    // the whole open.
    const indexes = await legacy.execute(
      `SELECT name FROM sqlite_master WHERE type = 'index'
         AND name IN ('idx_al_request_id', 'idx_alr_resource')`,
    );
    expect(indexes.rows.map((index) => String(index.name)).sort()).toEqual([
      "idx_al_request_id",
      "idx_alr_resource",
    ]);

    // Opening again is the ordinary case — the schema pass runs on every
    // open — and must be a no-op rather than a second migration.
    await ensureSchema(legacy);
    const again = await legacy.execute(
      `SELECT COUNT(*) AS count FROM api_logs`,
    );
    expect(Number(at(again.rows, 0).count)).toBe(1);
    legacy.close();
  });
});
