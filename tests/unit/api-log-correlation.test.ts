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
import { beforeEach, describe, expect, it } from "vitest";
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

// One file, one data directory, so a row one case wrote is a row the next
// case counts. That bit: the colliding-id case added a third call naming an
// order id two other cases assert the totals of, and the file failed under
// `--sequence.shuffle` while passing in declaration order (found in review).
// Isolation is cheaper than ordering by hand.
beforeEach(async () => {
  const { getDb } = await import("@/lib/db");
  const db = await getDb();
  await db.batch(
    [`DELETE FROM api_log_resources`, `DELETE FROM api_logs`],
    "write",
  );
});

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
      { requestId: RETRY_REQUEST_ID },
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
        { requestId: value },
        { limit: 20, offset: 0 },
      );
      expect(page.logs.map((log) => log.id)).not.toContain("REQ-NO-HEADER");
      expect(page.total).toBe(0);
    }
  });
});

describe("one call by its own row id", () => {
  it("answers exactly that call, and nothing once it is gone or paged past", async () => {
    // The link a workflow run gives each step (#361): the proxy names the
    // row in x-paypal-emulator-log-id, and a GET step carries no request id to match.
    const { addApiLog, getApiLogPage } = await import("@/lib/api-log-store");
    await addApiLog(recorded({ id: "REQ-THE-ONE" }));
    await addApiLog(recorded({ id: "REQ-ANOTHER" }));

    const page = await getApiLogPage(
      { log: "REQ-THE-ONE" },
      { limit: 20, offset: 0 },
    );
    expect(page).toMatchObject({ total: 1 });
    expect(page.logs.map((log) => log.id)).toEqual(["REQ-THE-ONE"]);

    const past = await getApiLogPage(
      { log: "REQ-THE-ONE" },
      { limit: 20, offset: 20 },
    );
    expect(past).toEqual({ logs: [], total: 1 });

    const pruned = await getApiLogPage(
      { log: "REQ-PRUNED" },
      { limit: 20, offset: 0 },
    );
    expect(pruned).toEqual({ logs: [], total: 0 });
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
      { resource: SAMPLE_ORDERS.chenCaptured },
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
      { resource: SAMPLE_ORDERS.chenCaptured },
      { limit: 1, offset: 0 },
    );
    const second = await getApiLogPage(
      { resource: SAMPLE_ORDERS.chenCaptured },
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
      { resource: SAMPLE_ORDERS.euro },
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
      { resource: SAMPLE_ORDERS.chenCaptured },
      { limit: 20, offset: 0 },
    );
    const transaction = await getApiLogPage(
      { resource: SAMPLE_TRANSACTIONS.completed },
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

  it("keeps two resources that share one id string apart by kind", async () => {
    // PayPal does not promise an order id and a reporting transaction id can
    // never be the same string, and a lookup on the id alone put one capture
    // call on both timelines (found in review). The kind is what separates
    // them, and a timeline always knows its own.
    const { addApiLog, getApiLogPage, getApiLogSummariesForResource } =
      await import("@/lib/api-log-store");
    const shared = SAMPLE_ORDERS.chenCaptured;
    await seedOrderSession();
    await addApiLog(
      recorded({
        id: "REQ-REPORTING-COLLIDE",
        method: "GET",
        path: "/v1/reporting/transactions?start_date=2026-09-02",
        status: 200,
        responseBody: JSON.stringify({
          transaction_details: [
            { transaction_info: { transaction_id: shared } },
          ],
        }),
        createdAt: "2026-09-02T10:00:00.000Z",
      }),
    );

    const asOrder = await getApiLogPage(
      { resource: shared, kind: "order" },
      { limit: 20, offset: 0 },
    );
    const asTransaction = await getApiLogPage(
      { resource: shared, kind: "transaction" },
      { limit: 20, offset: 0 },
    );
    expect(asOrder.logs.map((log) => log.id)).toEqual([
      "REQ-CAPTURE-201",
      "REQ-CREATE-201",
    ]);
    expect(asOrder.total).toBe(2);
    expect(asTransaction.logs.map((log) => log.id)).toEqual([
      "REQ-REPORTING-COLLIDE",
    ]);
    expect(asTransaction.total).toBe(1);

    // The timeline panel is the surface the bleed was visible on.
    expect(
      (await getApiLogSummariesForResource(shared, "transaction", 5)).map(
        (call) => call.id,
      ),
    ).toEqual(["REQ-REPORTING-COLLIDE"]);

    // Without a kind the Requests page is a log rather than a timeline, so it
    // shows all three and says so in its header.
    const everyKind = await getApiLogPage(
      { resource: shared },
      { limit: 20, offset: 0 },
    );
    expect(everyKind.total).toBe(3);
  });

  it("narrows an id's kinds to the one a timeline asked about", async () => {
    // A URL that names a kind is asking one timeline's question. Answering it
    // with every kind the id was named as made the link a payment page emits
    // say the id was more than one resource and drop the timeline link it had
    // just come from (found in review).
    const { addApiLog, resourceKindsForId } =
      await import("@/lib/api-log-store");
    const shared = SAMPLE_ORDERS.chenCaptured;
    await seedOrderSession();
    await addApiLog(
      recorded({
        id: "REQ-REPORTING-NARROW",
        method: "GET",
        path: "/v1/reporting/transactions?start_date=2026-09-04",
        status: 200,
        responseBody: JSON.stringify({
          transaction_details: [
            { transaction_info: { transaction_id: shared } },
          ],
        }),
        createdAt: "2026-09-04T10:00:00.000Z",
      }),
    );

    expect(await resourceKindsForId(shared)).toEqual(["order", "transaction"]);
    expect(await resourceKindsForId(shared, "order")).toEqual(["order"]);
    expect(await resourceKindsForId(shared, "transaction")).toEqual([
      "transaction",
    ]);
    // A kind the id was never named as is not a kind it has.
    expect(await resourceKindsForId(shared, "refund")).toEqual([]);
  });

  it("answers an id's kinds from the table, not from one page of it", async () => {
    // The header on the Requests page rests on this. Reading the kinds off
    // the rows on screen made an id with more calls than fit on a page say
    // one kind on page 1 and two on page 2, and offer a timeline link on the
    // page where the second kind happened not to appear (found in review).
    const { addApiLog, resourceKindsForId } =
      await import("@/lib/api-log-store");
    const shared = SAMPLE_ORDERS.chenCaptured;
    await seedOrderSession();
    // Enough Orders v2 calls to fill the filtered page, then the reporting
    // call that gives the id its second kind, oldest last.
    for (let index = 0; index < 22; index += 1) {
      await addApiLog(
        recorded({
          id: `REQ-PAGE-${index}`,
          method: "GET",
          path: `/v2/checkout/orders/${shared}`,
          status: 200,
          responseBody: JSON.stringify({ id: shared }),
          createdAt: `2026-09-03T10:00:${String(index).padStart(2, "0")}.000Z`,
        }),
      );
    }
    await addApiLog(
      recorded({
        id: "REQ-REPORTING-OLD",
        method: "GET",
        path: "/v1/reporting/transactions?start_date=2026-08-01",
        status: 200,
        responseBody: JSON.stringify({
          transaction_details: [
            { transaction_info: { transaction_id: shared } },
          ],
        }),
        createdAt: "2026-08-01T10:00:00.000Z",
      }),
    );

    expect(await resourceKindsForId(shared)).toEqual(["order", "transaction"]);
    // An id nothing named has no kinds, which is what lets the header say
    // "Resource" rather than claiming one.
    expect(await resourceKindsForId(SAMPLE_ORDERS.euro)).toEqual([]);
  });

  it("lists a resource's calls without reading their bodies", async () => {
    const { getApiLogSummariesForResource } =
      await import("@/lib/api-log-store");
    await seedOrderSession();

    const calls = await getApiLogSummariesForResource(
      SAMPLE_ORDERS.chenCaptured,
      "order",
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
      await getApiLogSummariesForResource(
        SAMPLE_ORDERS.chenCaptured,
        "order",
        1,
      ),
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
  it("recovers the request id and the links the row already carried", async () => {
    // The api_logs table exactly as it was: eleven columns, no request id,
    // and no link table beside it. The stored headers are what the proxy has
    // always written, `paypal-request-id` among them, which is why the
    // migration can recover it: the first version of this migration claimed
    // it could not, and a row then read "Sent with no PayPal-Request-Id"
    // above its own stored header.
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
        {
          sql: `INSERT INTO api_logs
           (id, method, path, status, duration_ms, target, debug_id,
            request_headers, response_body, created_at)
         VALUES ('REQ-OLD-1', 'POST', ?, 201, 58, 'sandbox', 'mock-OLD1',
                 ?, ?, '2026-08-01T09:00:00.000Z')`,
          args: [
            `/v2/checkout/orders/${SAMPLE_ORDERS.chenCaptured}/capture`,
            JSON.stringify({
              "content-type": "application/json",
              "paypal-request-id": "old-req-1",
            }),
            // The answer to an Orders capture is the ORDER, with the capture
            // it minted inside its purchase unit, which is where the capture
            // id comes from.
            JSON.stringify({
              id: SAMPLE_ORDERS.chenCaptured,
              purchase_units: [
                {
                  payments: {
                    captures: [{ id: SAMPLE_CAPTURES.chenCaptured }],
                  },
                },
              ],
            }),
          ],
        },
        // A call that carried no header at all: the honest answer for it is
        // still NULL, and a migration that invented a value would fail here.
        {
          sql: `INSERT INTO api_logs
           (id, method, path, status, duration_ms, target, request_headers,
            created_at)
         VALUES ('REQ-OLD-2', 'GET', '/v1/identity/oauth2/userinfo', 200, 12,
                 'sandbox', ?, '2026-08-01T09:05:00.000Z')`,
          args: [JSON.stringify({ "content-type": "application/json" })],
        },
      ],
      "write",
    );

    const { ensureSchema } = await import("@/lib/db");
    await ensureSchema(legacy);

    const rows = await legacy.execute(
      `SELECT * FROM api_logs ORDER BY created_at`,
    );
    expect(rows.rows).toHaveLength(2);
    const row = at(rows.rows, 0);
    // Every stored value is untouched, and the new column is filled from the
    // headers the row was always carrying.
    expect(row.debug_id).toBe("mock-OLD1");
    expect(row.target).toBe("sandbox");
    expect(row.created_at).toBe("2026-08-01T09:00:00.000Z");
    expect(row.request_id).toBe("old-req-1");
    // No header, no id. Not a placeholder, which a later reader could match
    // on as though it were an idempotency key.
    expect(at(rows.rows, 1).request_id).toBeNull();
    // Who sent an older call was never recorded, so neither row is given an
    // origin: NULL is the developer's app, which is what every "your app"
    // reader counted these rows as before the column existed (#1052).
    expect(rows.rows.map((one) => one.origin)).toEqual([null, null]);

    // The links are recovered by the same rule a fresh row gets: the order in
    // the path and the capture in the response body, and nothing inferred.
    const links = await legacy.execute(
      `SELECT log_id, resource_id, resource_kind, source
         FROM api_log_resources ORDER BY position`,
    );
    expect(
      links.rows.map((link) => [
        String(link.log_id),
        String(link.resource_id),
        String(link.resource_kind),
        String(link.source),
      ]),
    ).toEqual([
      ["REQ-OLD-1", SAMPLE_ORDERS.chenCaptured, "order", "path"],
      ["REQ-OLD-1", SAMPLE_CAPTURES.chenCaptured, "capture", "response"],
    ]);

    // Both lookups have their index, created after the ALTER for the reason
    // idx_st_txn_id is: on a legacy file the column does not exist until the
    // ALTER has run, and a CREATE INDEX inside the schema batch would fail
    // the whole open. The resource index carries the KIND, because an id
    // string is only unique within one.
    const indexes = await legacy.execute(
      `SELECT name FROM sqlite_master WHERE type = 'index'
         AND name IN ('idx_al_request_id', 'idx_alr_resource',
                      'idx_alr_resource_kind')`,
    );
    expect(indexes.rows.map((index) => String(index.name)).sort()).toEqual([
      "idx_al_request_id",
      "idx_alr_resource_kind",
    ]);

    // Opening again is the ordinary case — the schema pass runs on every
    // open — and must be a no-op rather than a second migration.
    await ensureSchema(legacy);
    const again = await legacy.execute(
      `SELECT COUNT(*) AS count FROM api_logs`,
    );
    expect(Number(at(again.rows, 0).count)).toBe(2);
    const linksAgain = await legacy.execute(
      `SELECT COUNT(*) AS count FROM api_log_resources`,
    );

    expect(Number(at(linksAgain.rows, 0).count)).toBe(2);
    legacy.close();
  });
  it("recovers a row an older build wrote after the migration", async () => {
    // Two builds share one data directory on a developer's machine. Gating
    // the recovery on the ALTER meant a row the older build wrote AFTER the
    // column existed kept denying the header it had stored, and got no links
    // either (found in review). This row is exactly that case: the column is
    // already there and the row arrives with it empty.
    const { ensureSchema } = await import("@/lib/db");
    const roundTrip = createClient({
      url: `file:${join(dir, "round-trip.db")}`,
    });
    await ensureSchema(roundTrip);
    await roundTrip.execute({
      sql: `INSERT INTO api_logs
              (id, method, path, status, duration_ms, target, request_headers,
               response_body, created_at)
            VALUES ('REQ-OLD-BUILD', 'POST', ?, 201, 31, 'sandbox', ?, ?,
                    '2026-09-05T12:00:00.000Z')`,
      args: [
        `/v2/checkout/orders/${SAMPLE_ORDERS.chenCaptured}/capture`,
        JSON.stringify({ "paypal-request-id": "after-migration-1" }),
        JSON.stringify({ id: SAMPLE_ORDERS.chenCaptured }),
      ],
    });

    // The next open is the developer switching back to this build.
    await ensureSchema(roundTrip);
    const row = await roundTrip.execute(
      `SELECT request_id FROM api_logs WHERE id = 'REQ-OLD-BUILD'`,
    );
    expect(at(row.rows, 0).request_id).toBe("after-migration-1");
    const links = await roundTrip.execute(
      `SELECT resource_kind FROM api_log_resources
         WHERE log_id = 'REQ-OLD-BUILD'`,
    );
    expect(links.rows.map((link) => String(link.resource_kind))).toEqual([
      "order",
    ]);
    roundTrip.close();
  });

  it("links a row re-dated behind the watermark", async () => {
    // `created_at` is not monotonic: the sample seeder re-dates its rows on
    // every staleness check, so a row can land BEHIND the mark. A watermark
    // alone never looked at it again (found in review), which is why the pass
    // also takes any row with no links at all.
    const { ensureSchema } = await import("@/lib/db");
    const reDated = createClient({ url: `file:${join(dir, "re-dated.db")}` });
    await ensureSchema(reDated);
    await reDated.execute({
      sql: `INSERT INTO api_logs
              (id, method, path, status, duration_ms, target, request_headers,
               response_body, created_at)
            VALUES ('REQ-RE-DATED', 'GET', ?, 200, 12, 'sandbox', '{}', ?,
                    '2026-09-04T08:00:00.000Z')`,
      args: [
        `/v2/checkout/orders/${SAMPLE_ORDERS.chenCaptured}`,
        JSON.stringify({ id: SAMPLE_ORDERS.chenCaptured }),
      ],
    });
    // Move the watermark past it, which is what a later row then a re-date
    // produces.
    await reDated.execute({
      sql: `INSERT INTO paypal_emulator_config (key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      args: ["api_log_links_read_to", "2026-09-09T00:00:00.000Z"],
    });

    await ensureSchema(reDated);
    const links = await reDated.execute(
      `SELECT resource_id FROM api_log_resources WHERE log_id = 'REQ-RE-DATED'`,
    );
    expect(links.rows.map((link) => String(link.resource_id))).toEqual([
      SAMPLE_ORDERS.chenCaptured,
    ]);
    reDated.close();
  });
});
