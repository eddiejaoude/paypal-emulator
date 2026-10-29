/**
 * Finding a stored delivery by PayPal's event id (#867): the poll relay's
 * pre-filter (hasEventWithPayloadId, once per fetched event on every tick)
 * and the tunnel's redelivery lookup (findEventsByPayloadId).
 *
 * Both used to match `id = ? OR raw_body LIKE ?`, and the unanchored LIKE
 * made SQLite read every stored body on every call. The body match is only
 * needed for a row written before payload_event_id existed, whose column
 * migrated in as NULL, so the lookups now reach every other row through
 * idx_we_payload_event_id. The plan is asserted through @libsql/client, the
 * driver PayPal Emulator runs on, rather than the sqlite3 CLI.
 *
 * Runs against a real SQLite file in a temp dir; the stores are reached
 * through `await import` so the data dir is in place before lib/db opens
 * (tests/support/temp-data-dir.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InStatement } from "@libsql/client";
import { tempDataDir } from "../support/temp-data-dir";
import type { ReceivedEvent } from "@/lib/webhook-store";

tempDataDir("webhook-store-payload-id", {
  environment: "offline",
  credentials: false,
});

const store = import("@/lib/webhook-store");
const dbModule = import("@/lib/db");

/** A delivery PayPal Emulator stored under row id `id` with `body`. */
function delivery(
  id: string,
  body: unknown,
  receivedAt = "2026-10-01T10:00:00.000Z",
): ReceivedEvent {
  return {
    id,
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt,
    headers: { "paypal-transmission-id": id },
    rawBody: typeof body === "string" ? body : JSON.stringify(body),
    forwarded: false,
    attempts: [],
  };
}

async function stored(event: ReceivedEvent): Promise<void> {
  const { addEvent } = await store;
  await addEvent(event);
}

/**
 * A row as an older build left it: its body carries the event id, but the
 * payload_event_id column was added later and migrated in as NULL.
 */
async function legacy(event: ReceivedEvent): Promise<void> {
  await stored(event);
  const db = await (await dbModule).getDb();
  await db.execute({
    sql: `UPDATE webhook_events SET payload_event_id = NULL WHERE id = ?`,
    args: [event.id],
  });
}

/** The statements `run` sends through the client's `execute`. */
async function statementsOf(run: () => Promise<unknown>) {
  const db = await (await dbModule).getDb();
  const execute = db.execute.bind(db);
  const seen: Exclude<InStatement, string>[] = [];
  const spy = vi
    .spyOn(db, "execute")
    .mockImplementation(async (statement: InStatement) => {
      if (typeof statement !== "string") seen.push(statement);
      return execute(statement);
    });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return { db, seen };
}

beforeEach(async () => {
  const db = await (await dbModule).getDb();
  await db.execute(`DELETE FROM webhook_events`);
});

describe("the event id lookups use an index (#867)", () => {
  it.each([
    ["hasEventWithPayloadId", "has"],
    ["findEventsByPayloadId", "find"],
  ] as const)(
    "%s is planned without a SCAN of webhook_events",
    async (_name, which) => {
      const { hasEventWithPayloadId, findEventsByPayloadId } = await store;
      const { db, seen } = await statementsOf(() =>
        which === "has"
          ? hasEventWithPayloadId("WH-EVT-PLAN")
          : findEventsByPayloadId("WH-EVT-PLAN"),
      );
      const lookup = seen.find(({ sql }) => /FROM webhook_events/.test(sql));
      if (!lookup) throw new Error("the lookup sent no statement");

      const plan = await db.execute({
        ...lookup,
        sql: `EXPLAIN QUERY PLAN ${lookup.sql}`,
      });
      const details = plan.rows.map((row) => String(row.detail));

      expect(details.join("\n")).not.toMatch(/SCAN webhook_events/);
      expect(details).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /SEARCH webhook_events USING INDEX idx_we_payload_event_id/,
          ),
        ]),
      );
    },
  );
});

describe("hasEventWithPayloadId", () => {
  it("hasEventWithPayloadId finds an event stored by payload_event_id", async () => {
    // A tunnel delivery: keyed by its transmission id, carrying the event
    // id only in its body.
    const { hasEventWithPayloadId } = await store;
    await stored(delivery("TRANSMISSION-A", { id: "WH-EVT-A" }));

    expect(await hasEventWithPayloadId("WH-EVT-A")).toBe(true);
  });

  it("hasEventWithPayloadId finds a polled event stored by row id", async () => {
    // The poller keys a row by the event id. The body here names no id, so
    // only the row id can answer.
    const { hasEventWithPayloadId } = await store;
    await stored(delivery("WH-EVT-B", "not json"));

    expect(await hasEventWithPayloadId("WH-EVT-B")).toBe(true);
  });

  it("hasEventWithPayloadId finds a legacy row with a NULL payload_event_id by its body", async () => {
    const { hasEventWithPayloadId } = await store;
    await legacy(delivery("TRANSMISSION-C", { id: "WH-EVT-C" }));

    expect(await hasEventWithPayloadId("WH-EVT-C")).toBe(true);
  });

  it("hasEventWithPayloadId ignores a row whose body only mentions the id outside the top-level id", async () => {
    // A different event whose resource happens to carry the id: its own
    // event id is stored, so its body is never searched.
    const { hasEventWithPayloadId } = await store;
    await stored(
      delivery("TRANSMISSION-D", {
        id: "WH-EVT-OTHER",
        resource: { id: "WH-EVT-D" },
      }),
    );

    expect(await hasEventWithPayloadId("WH-EVT-D")).toBe(false);
  });

  it.each(["WH-EVT-_", "WH%", "%", "_"])(
    "hasEventWithPayloadId treats LIKE wildcards in the id as literals: %o",
    async (wildcard) => {
      const { hasEventWithPayloadId } = await store;
      await legacy(delivery("TRANSMISSION-E", { id: "WH-EVT-E" }));

      expect(await hasEventWithPayloadId(wildcard)).toBe(false);
    },
  );

  it("hasEventWithPayloadId returns false for an empty id", async () => {
    // A body with an empty id, stored as legacy, would match `"id":""`.
    const { hasEventWithPayloadId } = await store;
    await legacy(delivery("TRANSMISSION-F", { id: "" }));

    expect(await hasEventWithPayloadId("")).toBe(false);
  });
});

describe("findEventsByPayloadId", () => {
  it("returns every matching attempt, legacy rows included, oldest first", async () => {
    const { findEventsByPayloadId } = await store;
    const id = "WH-EVT-G";
    // The legacy rows first: written after a row that stores the id, each
    // would conflict on idx_we_payload_event_id and merge into it.
    await legacy(
      delivery("TRANSMISSION-G-OLD", { id }, "2026-10-01T10:00:00.000Z"),
    );
    await legacy(
      delivery("TRANSMISSION-G-MID", { id }, "2026-10-01T10:01:00.000Z"),
    );
    await stored(
      delivery("TRANSMISSION-G-NEW", { id }, "2026-10-01T10:03:00.000Z"),
    );
    // Keyed by the event id itself, with a body that names none.
    await stored(delivery(id, "not json", "2026-10-01T10:02:00.000Z"));
    // Mentions the id below the top level only: a different event.
    await legacy(
      delivery(
        "TRANSMISSION-G-MENTION",
        { id: "WH-EVT-H", resource: { id } },
        "2026-10-01T09:59:00.000Z",
      ),
    );

    const found = await findEventsByPayloadId(id);

    expect(found.map((event) => event.id)).toEqual([
      "TRANSMISSION-G-OLD",
      "TRANSMISSION-G-MID",
      id,
      "TRANSMISSION-G-NEW",
    ]);
  });

  it("returns nothing for an empty id", async () => {
    const { findEventsByPayloadId } = await store;
    await legacy(delivery("TRANSMISSION-I", { id: "" }));

    expect(await findEventsByPayloadId("")).toEqual([]);
  });
});
