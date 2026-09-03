/**
 * Bootstrap-race regression test for lib/db.ts.
 *
 * The bug: readiness was a flag set AFTER `await ensureSchema()`, so two
 * concurrent first-open callers — the dashboard layout, the page it wraps and
 * a route handler all call getDb() on the same tick — both saw "not ready"
 * and both ran the schema work. That work includes migratePaymentsTable, a
 * create-copy-drop-rename that snapshots `PRAGMA table_info` BEFORE it awaits:
 * the loser of the race rebuilds from a stale snapshot, against a table the
 * winner has already dropped.
 *
 * The fix makes the open PROMISE the readiness signal, so this test counts
 * how many times the rebuild inspects the table: exactly once, no matter how
 * many callers arrive together.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import type { Client, InStatement } from "@libsql/client";
import type * as LibSql from "@libsql/client";

const dir = mkdtempSync(`${tmpdir()}/studio-bootstrap-`);
// lib/db.ts joins STUDIO_DATA_DIR onto cwd, so hand it a relative path.
process.env.STUDIO_DATA_DIR = relative(process.cwd(), dir);
// No credentials → the current environment resolves to the offline file, which
// is the one seeded with a legacy table below.
delete process.env.PAYPAL_CLIENT_ID;
delete process.env.PAYPAL_CLIENT_SECRET;
delete process.env.PAYPAL_ENVIRONMENT;

const OFFLINE_DB = join(dir, "offline.db");

/** Every SQL statement lib/db.ts runs through a client it opened itself. */
const executed: string[] = [];

// Wrap the real driver so the test can count statements without stubbing any
// behaviour: the database work below is genuine.
vi.mock("@libsql/client", async () => {
  const actual = await vi.importActual<typeof LibSql>("@libsql/client");
  return {
    ...actual,
    createClient: (config: Parameters<typeof actual.createClient>[0]) => {
      const client = actual.createClient(config);
      const execute = client.execute.bind(client);
      return Object.assign(client, {
        execute: (stmt: InStatement) => {
          executed.push(typeof stmt === "string" ? stmt : stmt.sql);
          return execute(stmt);
        },
      }) as Client;
    },
  };
});

// Build a pre-row-key offline.db by hand, BEFORE lib/db loads, so the real
// ensureSchema() has to rebuild it exactly as it would a developer's file.
beforeAll(async () => {
  const { createClient } =
    await vi.importActual<typeof LibSql>("@libsql/client");
  const legacy = createClient({ url: `file:${OFFLINE_DB}` });
  await legacy.batch(
    [
      `CREATE TABLE synced_transactions (
        id              TEXT PRIMARY KEY,
        status          TEXT NOT NULL,
        amount          REAL NOT NULL,
        currency        TEXT NOT NULL,
        fee             REAL,
        paypal_order_id TEXT,
        refunded_amount REAL NOT NULL DEFAULT 0,
        customer        TEXT NOT NULL DEFAULT '',
        customer_name   TEXT NOT NULL DEFAULT '',
        created_at      TEXT NOT NULL,
        intent          TEXT NOT NULL DEFAULT 'CAPTURE',
        raw             TEXT NOT NULL DEFAULT '{}'
      )`,
      `INSERT INTO synced_transactions
         (id, status, amount, currency, customer, created_at, intent)
       VALUES ('5TY05013RG002845M', 'COMPLETED', 149.99, 'USD',
               'sarah.chen@email.com', '2026-06-14T14:23:01Z', 'CAPTURE')`,
    ],
    "write",
  );
  legacy.close();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** How many times the payments rebuild inspected the table's shape. */
function rebuildProbes(): number {
  return executed.filter((sql) =>
    sql.includes("PRAGMA table_info(synced_transactions)"),
  ).length;
}

// Imported inside the cases, never at the top: lib/db resolves its data
// directory at module load, so it must not load until STUDIO_DATA_DIR is set
// and the legacy file exists — the same reason every other store test here
// defers it.

describe("getDb — memoized bootstrap", () => {
  it("runs the legacy rebuild once for concurrent first opens", async () => {
    const { getDb } = await import("@/lib/db");

    // Six callers on the same tick, exactly as a first page render produces.
    const clients = await Promise.all([
      getDb(),
      getDb(),
      getDb(),
      getDb(),
      getDb(),
      getDb(),
    ]);

    // One shared connection, and one rebuild.
    for (const client of clients) expect(client).toBe(clients[0]);
    expect(rebuildProbes()).toBe(1);

    // The rebuild really happened: the table is on the current shape and the
    // legacy row survived it, keyed by its old id.
    const info = await clients[0].execute(
      `PRAGMA table_info(synced_transactions)`,
    );
    const columns = info.rows.map((r) => String(r.name));
    expect(columns).toContain("row_key");
    expect(columns).toContain("kind");
    const rows = await clients[0].execute(
      `SELECT row_key, kind, intent FROM synced_transactions`,
    );
    expect(rows.rows).toHaveLength(1);
    expect(String(rows.rows[0].row_key)).toBe("5TY05013RG002845M");
    expect(String(rows.rows[0].kind)).toBe("transaction");
    expect(rows.rows[0].intent).toBeNull();
  });

  it("does not re-run the schema work on later opens", async () => {
    const { getDb } = await import("@/lib/db");
    const before = rebuildProbes();
    await getDb();
    await getDb();
    expect(rebuildProbes()).toBe(before);
  });

  it("puts the file in WAL mode with a busy timeout", async () => {
    const { getDb } = await import("@/lib/db");
    const db = await getDb();
    const journal = await db.execute(`PRAGMA journal_mode`);
    expect(String(journal.rows[0].journal_mode).toLowerCase()).toBe("wal");
    const busy = await db.execute(`PRAGMA busy_timeout`);
    expect(Number(busy.rows[0].timeout)).toBe(5000);
  });
});
