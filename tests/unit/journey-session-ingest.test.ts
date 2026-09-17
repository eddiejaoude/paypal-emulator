/**
 * The recording session a call was captured by, in SQL (#444).
 *
 * A journey is built from the calls one recording session captured, so the
 * whole feature rests on three things that live in the schema and the queries
 * rather than in TypeScript: what `api_logs.session_id` holds when no
 * recording was open, what "the calls this recording captured" answers, and
 * what the 500-row prune does to evidence a saved journey depends on.
 *
 * The failures these cases are shaped against:
 *
 *   • a placeholder written where no recording was open, which the session
 *     lookup would then match on, handing a journey calls it never captured;
 *   • a lookup that mixes two recordings, or reads a story backwards;
 *   • a prune that sweeps a saved journey's evidence, leaving a journey that
 *     lies about what happened;
 *   • an exemption so broad that a DISCARDED recording keeps its calls
 *     forever, when discarding is the developer saying to keep nothing.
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
import type { JourneyStatus } from "@/lib/journey-model";

const dir = tempDataDir("journey-session-ingest", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

/**
 * How many inserts pass between trims inside the store (PRUNE_EVERY in
 * lib/api-log-store.ts, which does not export it). The counter is module
 * state this file cannot read, so driving this many inserts is what makes a
 * trim certain rather than likely.
 */
const INSERTS_PER_TRIM = 50;

/** Rows the store keeps (MAX_LOGS in lib/api-log-store.ts). */
const MAX_LOGS = 500;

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

/**
 * A journeys row, written with a direct statement rather than through
 * lib/journey-store.ts: what these cases need from a journey is its status
 * and its recording id, which is exactly what the prune asks the table for.
 */
async function journey(row: {
  id: string;
  recordingId: string;
  status: JourneyStatus;
}): Promise<void> {
  const { getDb } = await import("@/lib/db");
  const db = await getDb();
  await db.execute({
    sql: `INSERT INTO journeys
            (id, recording_id, source, mode, status, started_at)
          VALUES (?, ?, 'app', 'offline', ?, ?)`,
    args: [row.id, row.recordingId, row.status, "2026-09-01T09:00:00.000Z"],
  });
}

/**
 * Enough unclaimed calls to put the table over the cap, all of them NEWER
 * than the stamped rows each case seeds, so nothing seeded is inside the
 * window the prune keeps.
 *
 * Written straight to the table in one statement rather than through the
 * store: what these rows are for is being numerous and recent, and 560 trips
 * through addApiLog would be 560 write batches for scenery.
 */
async function fillPastTheCap(): Promise<void> {
  const { getDb } = await import("@/lib/db");
  const db = await getDb();
  await db.execute({
    sql: `INSERT INTO api_logs
            (id, method, path, status, duration_ms, target, request_headers,
             request_body, response_body, created_at)
          WITH RECURSIVE filler(i) AS (
            SELECT 1 UNION ALL SELECT i + 1 FROM filler WHERE i < ?
          )
          SELECT printf('REQ-FILL-%03d', i), 'GET', '/v2/checkout/orders',
                 200, 1, 'emulator', '{}', '', '',
                 printf('2026-09-02T00:00:00.%03dZ', i)
            FROM filler`,
    args: [MAX_LOGS + 60],
  });
}

/** Drive the store's insert path until a trim has certainly run. */
async function trim(): Promise<void> {
  const { addApiLog } = await import("@/lib/api-log-store");
  for (let i = 0; i < INSERTS_PER_TRIM; i += 1) {
    await addApiLog(
      recorded({
        id: `REQ-TRIM-${i}`,
        createdAt: `2026-09-03T00:00:00.${String(i).padStart(3, "0")}Z`,
      }),
    );
  }
}

/** Whether a row is still in the table at all, by its own id. */
async function stillStored(id: string): Promise<boolean> {
  const { getDb } = await import("@/lib/db");
  const db = await getDb();
  const result = await db.execute({
    sql: `SELECT id FROM api_logs WHERE id = ?`,
    args: [id],
  });
  return result.rows.length === 1;
}

// One file, one data directory, so the rows one case wrote are rows the next
// case would otherwise count — and the prune cases deliberately fill the
// table past its cap.
beforeEach(async () => {
  const { getDb } = await import("@/lib/db");
  const db = await getDb();
  await db.batch(
    [
      `DELETE FROM api_log_resources`,
      `DELETE FROM api_logs`,
      `DELETE FROM journeys`,
    ],
    "write",
  );
});

describe("the recording a call was captured by", () => {
  it("stores the session it was stamped with, and nothing at all when it was stamped with none", async () => {
    const { addApiLog, getApiLogs } = await import("@/lib/api-log-store");
    await addApiLog(recorded({ id: "REQ-IN-SESSION", sessionId: "rec-1" }));
    await addApiLog(recorded({ id: "REQ-NO-SESSION" }));

    const logs = await getApiLogs(10);
    const byId = new Map(logs.map((log) => [log.id, log]));
    expect(byId.get("REQ-IN-SESSION")?.sessionId).toBe("rec-1");
    // Absent, not the empty string and not a "none" sentinel: a placeholder
    // is a value the session lookup below would match on, and matching it
    // would hand a journey a call no recording ever captured.
    expect(byId.get("REQ-NO-SESSION")?.sessionId).toBeUndefined();

    const { getDb } = await import("@/lib/db");
    const db = await getDb();
    const stored = await db.execute({
      sql: `SELECT session_id FROM api_logs WHERE id = ?`,
      args: ["REQ-NO-SESSION"],
    });
    expect(at(stored.rows, 0).session_id).toBeNull();
  });
});

describe("the calls one recording captured", () => {
  it("returns that recording's calls only, oldest first", async () => {
    const { addApiLog, getApiLogsForSession } =
      await import("@/lib/api-log-store");
    // Inserted out of order on purpose: the order is the recording's, not
    // the writer's.
    await addApiLog(
      recorded({
        id: "REQ-CAPTURE",
        sessionId: "rec-a",
        createdAt: "2026-09-01T10:00:02.000Z",
      }),
    );
    await addApiLog(
      recorded({
        id: "REQ-CREATE",
        sessionId: "rec-a",
        createdAt: "2026-09-01T10:00:00.000Z",
      }),
    );
    await addApiLog(
      recorded({
        id: "REQ-READ",
        sessionId: "rec-a",
        createdAt: "2026-09-01T10:00:01.000Z",
      }),
    );
    await addApiLog(recorded({ id: "REQ-OTHER-SESSION", sessionId: "rec-b" }));
    await addApiLog(recorded({ id: "REQ-UNCLAIMED" }));

    const captured = await getApiLogsForSession("rec-a", { limit: 20 });
    expect(captured.map((log) => log.id)).toEqual([
      "REQ-CREATE",
      "REQ-READ",
      "REQ-CAPTURE",
    ]);
  });

  it("answers with nothing for a recording that captured no calls", async () => {
    const { addApiLog, getApiLogsForSession } =
      await import("@/lib/api-log-store");
    await addApiLog(recorded({ id: "REQ-ELSEWHERE", sessionId: "rec-a" }));

    // An empty recording is a real state: the developer pressed record and
    // their application has not called yet. It is an empty list, never the
    // calls that belong to nobody.
    expect(await getApiLogsForSession("rec-empty", { limit: 20 })).toEqual([]);
  });

  it("stops at its limit, keeping the oldest calls", async () => {
    const { addApiLog, getApiLogsForSession } =
      await import("@/lib/api-log-store");
    for (const [index, id] of ["REQ-1", "REQ-2", "REQ-3"].entries()) {
      await addApiLog(
        recorded({
          id,
          sessionId: "rec-a",
          createdAt: `2026-09-01T10:00:0${index}.000Z`,
        }),
      );
    }

    const captured = await getApiLogsForSession("rec-a", { limit: 2 });
    expect(captured.map((log) => log.id)).toEqual(["REQ-1", "REQ-2"]);
  });
});

describe("the row cap and the evidence a journey rests on", () => {
  it("keeps a saved journey's call past the cap, while the unclaimed call beside it goes", async () => {
    const { addApiLog, getApiLogsForSession } =
      await import("@/lib/api-log-store");
    await journey({ id: "J-SAVED", recordingId: "rec-saved", status: "saved" });
    await addApiLog(
      recorded({
        id: "REQ-SAVED-EVIDENCE",
        sessionId: "rec-saved",
        createdAt: "2026-09-01T00:00:00.000Z",
      }),
    );
    // The control: same age, no recording, so the cap applies to it in full.
    await addApiLog(
      recorded({
        id: "REQ-UNCLAIMED",
        createdAt: "2026-09-01T00:00:01.000Z",
      }),
    );
    await fillPastTheCap();
    await trim();

    // The unclaimed neighbour going is what proves a trim really ran, and
    // that both rows were outside the window it kept.
    expect(await stillStored("REQ-UNCLAIMED")).toBe(false);
    const evidence = await getApiLogsForSession("rec-saved", { limit: 20 });
    expect(evidence.map((log) => log.id)).toEqual(["REQ-SAVED-EVIDENCE"]);
  });

  it("prunes a discarded recording's call like any other, and spares an open one's", async () => {
    const { addApiLog, getApiLogsForSession } =
      await import("@/lib/api-log-store");
    await journey({
      id: "J-DISCARDED",
      recordingId: "rec-discarded",
      status: "discarded",
    });
    await journey({
      id: "J-OPEN",
      recordingId: "rec-open",
      status: "recording",
    });
    await addApiLog(
      recorded({
        id: "REQ-DISCARDED-EVIDENCE",
        sessionId: "rec-discarded",
        createdAt: "2026-09-01T00:00:00.000Z",
      }),
    );
    await addApiLog(
      recorded({
        id: "REQ-OPEN-EVIDENCE",
        sessionId: "rec-open",
        createdAt: "2026-09-01T00:00:01.000Z",
      }),
    );
    await fillPastTheCap();
    await trim();

    // Discarding a recording is the developer saying to keep nothing, so its
    // calls are ordinary rows again.
    expect(await getApiLogsForSession("rec-discarded", { limit: 20 })).toEqual(
      [],
    );
    // The open recording is the contrast that makes the case about status
    // rather than about being stamped at all.
    const open = await getApiLogsForSession("rec-open", { limit: 20 });
    expect(open.map((log) => log.id)).toEqual(["REQ-OPEN-EVIDENCE"]);
  });
});

describe("a data directory written before this build", () => {
  it("gains the session column and the journeys table, and claims none of the calls it already held", async () => {
    // api_logs as it was before recording sessions existed, holding a call
    // the developer's app really made. Opening it under this build must add
    // the column and the table without a migration failing halfway, which is
    // what every read of this feature would hit as "no such column".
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
           (id, method, path, status, duration_ms, target, request_headers,
            created_at)
         VALUES ('REQ-OLD-1', 'POST', '/v2/checkout/orders', 201, 58,
                 'sandbox', '{}', '2026-08-01T09:00:00.000Z')`,
      ],
      "write",
    );

    const { ensureSchema } = await import("@/lib/db");
    await ensureSchema(legacy);

    // NULL, and never adopted: this call predates every recording, so no
    // journey can honestly claim it as evidence.
    const rows = await legacy.execute(
      `SELECT id, session_id FROM api_logs ORDER BY created_at`,
    );
    expect(at(rows.rows, 0).session_id).toBeNull();

    // And the table the sessions themselves live in is there to be written.
    await legacy.execute(
      `INSERT INTO journeys
         (id, recording_id, source, mode, status, started_at)
       VALUES ('J-MIGRATED', 'rec-migrated', 'app', 'sandbox', 'recording',
               '2026-08-02T09:00:00.000Z')`,
    );
    const open = await legacy.execute(
      `SELECT recording_id FROM journeys WHERE status = 'recording'`,
    );
    expect(at(open.rows, 0).recording_id).toBe("rec-migrated");
  });
});

describe("the focus a create order stamps on its recording", () => {
  // The recording proxy calls noteFocusOrder at INGEST the first time a
  // create order answers (app/api/paypal/[...path]/route.ts), so the read
  // path stays read-only. The stamp is keyed on the recording id the call
  // carried and gated on the still-open recording; these cases pin that.
  it("stamps the open recording, keyed on the recording id it was captured with", async () => {
    const { noteFocusOrder } = await import("@/lib/journey-store");
    const { getDb } = await import("@/lib/db");
    await journey({
      id: "J-OPEN",
      recordingId: "rec-focus",
      status: "recording",
    });

    await noteFocusOrder("rec-focus", "ORD-STAMP-0001");

    const db = await getDb();
    const row = await db.execute({
      sql: `SELECT focus_order_id FROM journeys WHERE id = ?`,
      args: ["J-OPEN"],
    });
    expect(at(row.rows, 0).focus_order_id).toBe("ORD-STAMP-0001");
  });

  it("does not touch a saved sibling that shares the recording id", async () => {
    const { noteFocusOrder } = await import("@/lib/journey-store");
    const { getDb } = await import("@/lib/db");
    // A sibling saved earlier and the recording still open share one id.
    await journey({ id: "J-SIB", recordingId: "rec-shared", status: "saved" });
    await journey({
      id: "J-LIVE",
      recordingId: "rec-shared",
      status: "recording",
    });

    await noteFocusOrder("rec-shared", "ORD-STAMP-0002");

    const db = await getDb();
    const rows = await db.execute({
      sql: `SELECT id, focus_order_id FROM journeys WHERE recording_id = ?
             ORDER BY id`,
      args: ["rec-shared"],
    });
    const byId = new Map(
      rows.rows.map((row) => [String(row.id), row.focus_order_id]),
    );
    // Only the open recording is stamped; the saved sibling is left alone.
    expect(byId.get("J-LIVE")).toBe("ORD-STAMP-0002");
    expect(byId.get("J-SIB")).toBeNull();
  });

  it("keeps the first create's order and ignores a later one", async () => {
    const { noteFocusOrder } = await import("@/lib/journey-store");
    const { getDb } = await import("@/lib/db");
    await journey({
      id: "J-FIRST",
      recordingId: "rec-first",
      status: "recording",
    });

    await noteFocusOrder("rec-first", "ORD-FIRST-0001");
    // A second create in the same recording does not move the focus: the
    // first supported root is the one the recording follows.
    await noteFocusOrder("rec-first", "ORD-SECOND-0002");

    const db = await getDb();
    const row = await db.execute({
      sql: `SELECT focus_order_id FROM journeys WHERE id = ?`,
      args: ["J-FIRST"],
    });
    expect(at(row.rows, 0).focus_order_id).toBe("ORD-FIRST-0001");
  });
});
