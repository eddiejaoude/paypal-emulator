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
import { beforeAll, describe, expect, it, vi } from "vitest";
import { SAMPLE_EMAILS } from "@/lib/sample-ids";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tempDataDir } from "../support/temp-data-dir";
import type { Client, InStatement } from "@libsql/client";
import type * as LibSql from "@libsql/client";
import { at } from "../support/at";

const dir = tempDataDir("bootstrap", { environment: null, credentials: false });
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
               '${SAMPLE_EMAILS.chen}', '2026-06-14T14:23:01Z', 'CAPTURE')`,
    ],
    "write",
  );
  legacy.close();
});

/** How many times the payments rebuild inspected the table's shape. */
function rebuildProbes(): number {
  return executed.filter((sql) =>
    sql.includes("PRAGMA table_info(synced_transactions)"),
  ).length;
}

// Imported inside the cases, never at the top, so the beforeAll above has
// built the legacy offline.db before lib/db opens it. The PAYPAL_EMULATOR_DATA_DIR
// ordering is belt and braces since #285: lib/db resolves the dir per use.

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
    expect(String(at(rows.rows, 0).row_key)).toBe("5TY05013RG002845M");
    expect(String(at(rows.rows, 0).kind)).toBe("transaction");
    expect(at(rows.rows, 0).intent).toBeNull();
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
    expect(String(at(journal.rows, 0).journal_mode).toLowerCase()).toBe("wal");
    const busy = await db.execute(`PRAGMA busy_timeout`);
    expect(Number(at(busy.rows, 0).timeout)).toBe(5000);
  });

  it("keeps connection-scoped pragmas on the one local connection", async () => {
    const { getDb } = await import("@/lib/db");
    const db = await getDb();
    const transaction = await db.transaction("read");

    try {
      const busy = await transaction.execute(`PRAGMA busy_timeout`);
      expect(Number(at(busy.rows, 0).timeout)).toBe(5000);
      const synchronous = await transaction.execute(`PRAGMA synchronous`);
      expect(Number(at(synchronous.rows, 0).synchronous)).toBe(1);
      await expect(db.execute(`SELECT 1`)).rejects.toMatchObject({
        code: "TRANSACTION_ACTIVE",
      });
    } finally {
      await transaction.rollback();
    }
  });
});

/**
 * The same promise cache, from the other end: a profile deleted while its
 * file is being opened for the FIRST time.
 *
 * Dropping the cache entry before awaiting the pending open let a racing
 * getDb() miss the cache, start a SECOND bootstrapDb on the same file — two
 * concurrent migrations, the exact thing the block above proves cannot
 * happen — and hold a live handle across the unlink, so SQLite wrote the WAL
 * sidecars back under the deleted path and the file the developer asked to
 * destroy came back holding rows.
 *
 * Last in the file deliberately: this opens a second database, which would
 * add rebuild probes to the counter the cases above assert on.
 */
describe("deleteProfileDb — a delete racing a first open", () => {
  it("hands the racing caller the same client, closed, not a second one", async () => {
    const { getDbForEnv, deleteProfileDb } = await import("@/lib/db");
    const file = join(dir, "sandbox.race.db");

    // Nothing cached for this file yet, which is the whole setup: the open
    // below is the first one, and the delete lands while it is still pending.
    const first = getDbForEnv({ sandbox: "race" });
    const deleting = deleteProfileDb("race");
    // Synchronously after, before any await: this is the caller that used to
    // find an empty cache and open the file all over again.
    const racing = getDbForEnv({ sandbox: "race" });
    await deleting;

    expect(await racing).toBe(await first);
    // Closed, so it fails loudly rather than quietly writing to a file that
    // is already gone.
    await expect((await racing).execute(`SELECT 1`)).rejects.toThrow();
    // Asserted on the disk, because the symptom was a file coming back: a
    // second client's first write recreates the database and its sidecars
    // under the path the unlink had just emptied.
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}-wal`)).toBe(false);
    expect(existsSync(`${file}-shm`)).toBe(false);
  });
});
