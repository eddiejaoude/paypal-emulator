/**
 * Read-discipline regression tests: the pages that show a handful of rows
 * must READ a handful of rows.
 *
 * The store's own rule (app/api/studio/search/route.ts) is that nothing loads
 * a whole table to slice it, and three places broke it: the Overview read
 * every payment and every event to render five of each, the sidebar activity
 * feed read three whole tables to render six items, and every event read
 * pulled 200 raw bodies plus headers to display none of them.
 *
 * These cases assert against the SQL that actually ran, not just the values
 * returned — a `.slice(0, 5)` over a full-table read would satisfy the row
 * counts while re-introducing the bug.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { relative } from "node:path";
import { tmpdir } from "node:os";
import type { Client, InStatement } from "@libsql/client";
import type * as LibSql from "@libsql/client";
import type { PaymentTransaction, Subscriber } from "@/types";
import type { ReceivedEvent } from "@/lib/webhook-store";

const dir = mkdtempSync(`${tmpdir()}/studio-bounded-`);
// lib/db.ts joins STUDIO_DATA_DIR onto cwd, so hand it a relative path.
process.env.STUDIO_DATA_DIR = relative(process.cwd(), dir);
process.env.PAYPAL_ENVIRONMENT = "offline";
delete process.env.PAYPAL_CLIENT_ID;
delete process.env.PAYPAL_CLIENT_SECRET;

/** Every statement the store ran, newest last. */
let executed: { sql: string; args: unknown }[] = [];

// Wrap the real driver: the queries below genuinely run, they are just also
// recorded, so a test can assert what was asked of the database.
vi.mock("@libsql/client", async () => {
  const actual = await vi.importActual<typeof LibSql>("@libsql/client");
  return {
    ...actual,
    createClient: (config: Parameters<typeof actual.createClient>[0]) => {
      const client = actual.createClient(config);
      const execute = client.execute.bind(client);
      return Object.assign(client, {
        execute: (stmt: InStatement) => {
          executed.push(
            typeof stmt === "string"
              ? { sql: stmt, args: [] }
              : { sql: stmt.sql, args: stmt.args },
          );
          return execute(stmt);
        },
      }) as Client;
    },
  };
});

const ROWS = 12;

function payment(n: number): PaymentTransaction {
  return {
    kind: "transaction",
    id: `TXN-${String(n).padStart(2, "0")}`,
    transactionId: `TXN-${String(n).padStart(2, "0")}`,
    status: "COMPLETED",
    amount: 10 + n,
    currency: "USD",
    customer: `buyer${n}@example.com`,
    createdAt: `2026-08-${String(n + 1).padStart(2, "0")}T00:00:00.000Z`,
  };
}

function event(n: number): ReceivedEvent {
  const id = `WH-EV-${String(n).padStart(2, "0")}`;
  return {
    id,
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: `2026-08-${String(n + 1).padStart(2, "0")}T01:00:00.000Z`,
    headers: { "paypal-transmission-id": id },
    rawBody: JSON.stringify({
      id: `EVT-${n}`,
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource_type: "capture",
      resource: {
        id: `CAP-${n}`,
        supplementary_data: { related_ids: { order_id: `ORD-${n}` } },
      },
    }),
    forwarded: true,
    attempts: [],
    verification: "studio-signed",
    origin: "local",
    processed: true,
  };
}

function subscriber(n: number): Subscriber {
  return {
    id: `I-SUB-${n}`,
    planId: n % 2 === 0 ? "P-EVEN" : "P-ODD",
    planName: "Pro",
    email: `buyer${n}@example.com`,
    status: n === 0 ? "CANCELLED" : "ACTIVE",
    nextBillingDate: "2026-09-01",
    amount: 29,
    currency: "USD",
    createdAt: `2026-08-${String(n + 1).padStart(2, "0")}T02:00:00.000Z`,
  };
}

beforeAll(async () => {
  // Imported here, not at the top: lib/db resolves its data directory at
  // module load, so it must not load before STUDIO_DATA_DIR is set.
  const store = await import("@/lib/sync-store");
  const events = await import("@/lib/webhook-store");

  await store.replacePayments(
    Array.from({ length: ROWS }, (_, n) => payment(n)),
  );
  await store.setSyncMeta("transactions", ROWS);
  for (let n = 0; n < ROWS; n += 1) {
    await events.addEvent(event(n));
    await store.upsertSubscriber(subscriber(n));
  }
  await store.setSyncMeta("webhook_events", ROWS);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Statements matching a table, recorded since the last reset. */
function queriesAgainst(table: string): { sql: string; args: unknown }[] {
  return executed.filter(
    (q) => q.sql.includes(`FROM ${table}`) && q.sql.startsWith("SELECT"),
  );
}

describe("Overview reads only the rows it shows", () => {
  it("caps the payment read in SQL rather than slicing a full table", async () => {
    const { listPayments } = await import("@/lib/paypal");
    executed = [];
    const rows = await listPayments(5);

    expect(rows).toHaveLength(5);
    // Newest first — the five it shows are the five most recent.
    expect(rows[0].id).toBe("TXN-11");

    const reads = queriesAgainst("synced_transactions");
    expect(reads).toHaveLength(1);
    expect(reads[0].sql).toContain("LIMIT ?");
    expect(reads[0].args).toEqual([5]);
    // The whole point: the archive column is never on a list read.
    expect(reads[0].sql).not.toContain("SELECT *");
    expect(reads[0].sql).not.toMatch(/\braw\b/);
  });

  it("caps the event read and never selects a body or headers", async () => {
    const { listWebhookEvents } = await import("@/lib/paypal");
    executed = [];
    const rows = await listWebhookEvents(5);

    expect(rows).toHaveLength(5);
    // The ids the feed matches on come back from their own columns, with no
    // body to parse.
    expect(rows[0].resourceId).toBe("CAP-11");
    expect(rows[0].resourceType).toBe("capture");
    expect(rows[0].relatedOrderId).toBe("ORD-11");

    const reads = queriesAgainst("webhook_events");
    expect(reads).toHaveLength(1);
    expect(reads[0].sql).toContain("LIMIT ?");
    expect(reads[0].sql).not.toContain("SELECT *");
    expect(reads[0].sql).not.toContain("raw_body");
    expect(reads[0].sql).not.toContain("headers");
  });
});

describe("the activity feed reads at most its own limit", () => {
  it("bounds all three tables to ACTIVITY_LIMIT", async () => {
    const { getActivityItems, ACTIVITY_LIMIT } = await import("@/lib/activity");
    executed = [];
    const items = await getActivityItems();

    expect(items).toHaveLength(ACTIVITY_LIMIT);
    for (const table of [
      "synced_transactions",
      "webhook_events",
      "subscribers",
    ]) {
      // Every read of these tables on the feed path is bounded — including
      // the cheap emptiness probes, which is why this asserts over all of
      // them rather than expecting exactly one.
      const reads = queriesAgainst(table);
      expect(reads.length).toBeGreaterThan(0);
      for (const read of reads) expect(read.sql).toContain("LIMIT");
      expect(
        reads.some((read) =>
          String(read.args).includes(String(ACTIVITY_LIMIT)),
        ),
      ).toBe(true);
    }
  });
});

describe("per-plan subscriber counts come from SQL", () => {
  it("counts every subscriber without listing any", async () => {
    const store = await import("@/lib/sync-store");
    executed = [];
    const counts = await store.countActiveSubscribersByPlan();

    // 12 subscribers, one cancelled (n = 0, an even plan).
    expect(counts).toEqual({ "P-EVEN": 5, "P-ODD": 6 });
    const reads = queriesAgainst("subscribers");
    expect(reads).toHaveLength(1);
    expect(reads[0].sql).toContain("GROUP BY plan_id");
    expect(reads[0].sql).toContain("COUNT(*)");
  });
});
