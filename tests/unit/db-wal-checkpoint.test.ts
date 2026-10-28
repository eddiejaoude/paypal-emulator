/**
 * The `-wal` sidecar and the database file it belongs to (#868).
 *
 * Every PayPal Emulator database runs in WAL mode, and SQLite folds a WAL back into
 * its file only at the 1000-page auto-checkpoint or when the last connection
 * closes. PayPal Emulator is stopped with Ctrl-C, which closed nothing, so a profile's
 * rows sat in `sandbox.<id>.db-wal` beside a 4 KB `.db` file: a copy or
 * backup of the `.db` alone was an empty database.
 *
 * Every assertion here reads a COPY of the `.db` file on its own, because
 * that is what a developer's backup holds. A client on the original would
 * read the sidecar too and prove nothing.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { copyFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { createClient, type Client, type InStatement } from "@libsql/client";
import type * as LibSql from "@libsql/client";
import { getDbForEnv, registerDbShutdown } from "@/lib/db";
import { tempDataDir } from "../support/temp-data-dir";
import { at } from "../support/at";

/** Flipped by a case to make every checkpoint fail the way a full disk would. */
const seeded = vi.hoisted(() => ({ failCheckpoint: false }));

// The real driver, with one fault a case can switch on: SQLite gives no
// portable way to make a checkpoint fail with something other than BUSY.
vi.mock("@libsql/client", async () => {
  const actual = await vi.importActual<typeof LibSql>("@libsql/client");
  return {
    ...actual,
    createClient: (config: Parameters<typeof actual.createClient>[0]) => {
      const client = actual.createClient(config);
      const execute = client.execute.bind(client);
      return Object.assign(client, {
        execute: (stmt: InStatement) => {
          const sql = typeof stmt === "string" ? stmt : stmt.sql;
          if (seeded.failCheckpoint && sql.includes("wal_checkpoint"))
            return Promise.reject(new Error("SQLITE_FULL: database is full"));
          return execute(stmt);
        },
      }) as Client;
    },
  };
});

const dir = tempDataDir("wal-checkpoint", {
  environment: null,
  credentials: false,
});

/** The busy_timeout lib/db.ts gives every connection, in milliseconds. */
const BUSY_TIMEOUT_MS = 5000;

/** Raw clients a case opened on purpose, closed once the file is done. */
const opened: Client[] = [];
afterAll(() => {
  for (const client of opened) client.close();
});

/** A connection that is not PayPal Emulator's: the earlier process, or an outside reader. */
function rawClient(file: string): Client {
  const client = createClient({ url: `file:${file}` });
  opened.push(client);
  return client;
}

/** Rows written into a table ensureSchema does not know, so it leaves them alone. */
async function writeProbeRows(client: Client, count: number): Promise<void> {
  await client.execute(`PRAGMA journal_mode = WAL`);
  await client.execute(`CREATE TABLE IF NOT EXISTS wal_probe (n INTEGER)`);
  for (let n = 0; n < count; n++)
    await client.execute({
      sql: `INSERT INTO wal_probe VALUES (?)`,
      args: [n],
    });
}

let copies = 0;

/**
 * How many probe rows a client opened on a copy of ONLY the `.db` file sees.
 * Zero when the table itself is still in the sidecar.
 */
async function probeRowsInDbFileAlone(file: string): Promise<number> {
  const copy = join(dir, `copy-${++copies}.db`);
  copyFileSync(file, copy);
  const client = createClient({ url: `file:${copy}` });
  try {
    const table = await client.execute(
      `SELECT count(*) AS n FROM sqlite_master WHERE name = 'wal_probe'`,
    );
    if (Number(at(table.rows, 0).n) === 0) return 0;
    const rows = await client.execute(`SELECT count(*) AS n FROM wal_probe`);
    return Number(at(rows.rows, 0).n);
  } finally {
    client.close();
  }
}

describe("bootstrapDb and the write-ahead log", () => {
  it("bootstrapDb folds an existing WAL into the database file on open", async () => {
    const file = join(dir, "sandbox.abandoned.db");
    // The process before this one: it wrote, and it was stopped without
    // closing anything. Left open here for the same reason.
    await writeProbeRows(rawClient(file), 3);
    expect(await probeRowsInDbFileAlone(file)).toBe(0);

    await getDbForEnv({ sandbox: "abandoned" });

    expect(await probeRowsInDbFileAlone(file)).toBe(3);
  });

  it("bootstrapDb opens normally when the checkpoint is blocked by another reader", async () => {
    const file = join(dir, "sandbox.blocked.db");
    await writeProbeRows(rawClient(file), 2);
    // An outside tool mid-read: a snapshot that pins the log, so the log
    // cannot be reset until it ends.
    const reading = await rawClient(file).transaction("read");
    await reading.execute(`SELECT count(*) FROM wal_probe`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const started = performance.now();
      const db = await getDbForEnv({ sandbox: "blocked" });
      const elapsedMs = performance.now() - started;

      // Never waits out the busy timeout: this open is a first request.
      expect(elapsedMs).toBeLessThan(BUSY_TIMEOUT_MS);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(file);
      // Opened for real, with the wait every request relies on put back.
      const busy = await db.execute(`PRAGMA busy_timeout`);
      expect(Number(at(busy.rows, 0).timeout)).toBe(BUSY_TIMEOUT_MS);
      const rows = await db.execute(`SELECT count(*) AS n FROM wal_probe`);
      expect(Number(at(rows.rows, 0).n)).toBe(2);
    } finally {
      warn.mockRestore();
      await reading.rollback();
    }
  });

  it("bootstrapDb on a brand new file opens with no rows stranded in the WAL", async () => {
    const file = join(dir, "sandbox.fresh.db");
    await getDbForEnv({ sandbox: "fresh" });

    expect(statSync(`${file}-wal`).size).toBe(0);
    const copy = join(dir, "fresh-copy.db");
    copyFileSync(file, copy);
    const client = createClient({ url: `file:${copy}` });
    try {
      const tables = await client.execute(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_runs'`,
      );
      expect(tables.rows).toHaveLength(1);
    } finally {
      client.close();
    }
  });

  it("bootstrapDb opens normally when the checkpoint itself fails", async () => {
    const file = join(dir, "sandbox.full.db");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    seeded.failCheckpoint = true;

    try {
      const db = await getDbForEnv({ sandbox: "full" });

      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(file);
      expect(String(warn.mock.calls[0]?.[0])).toContain("SQLITE_FULL");
      // Cached, not dropped as a failed open, and with its lock wait back.
      expect(await getDbForEnv({ sandbox: "full" })).toBe(db);
      const busy = await db.execute(`PRAGMA busy_timeout`);
      expect(Number(at(busy.rows, 0).timeout)).toBe(BUSY_TIMEOUT_MS);
    } finally {
      seeded.failCheckpoint = false;
      warn.mockRestore();
    }
  });

  it("journal_size_limit trims a log past 1 MiB once a checkpoint resets it", async () => {
    const file = join(dir, "sandbox.bounded.db");
    const db = await getDbForEnv({ sandbox: "bounded" });
    await db.execute(`CREATE TABLE wal_bulk (blob BLOB)`);
    // 471 frames, 1,940,552 bytes of log on @libsql/client 0.18: well past
    // the limit, and half a log short of the 1000-page auto-checkpoint that
    // would reset it first.
    for (let n = 0; n < 150; n++)
      await db.execute({
        sql: `INSERT INTO wal_bulk VALUES (zeroblob(4096))`,
        args: [],
      });
    expect(statSync(`${file}-wal`).size).toBeGreaterThan(1024 * 1024);

    await db.execute(`PRAGMA wal_checkpoint(RESTART)`);
    // The next write starts the log over, which is when the limit applies.
    await db.execute(`DELETE FROM wal_bulk WHERE rowid = 1`);

    expect(statSync(`${file}-wal`).size).toBeLessThanOrEqual(1024 * 1024);
  });
});

describe("registerDbShutdown", () => {
  it("leaves a signal nobody else handles alone, so Ctrl-C still ends the process", () => {
    const events = new EventEmitter();
    registerDbShutdown(events);

    expect(events.listenerCount("SIGINT")).toBe(0);
    expect(events.listenerCount("SIGTERM")).toBe(0);
  });

  it.each(["SIGINT", "SIGTERM"] as const)(
    "a %s stop leaves a profile's rows in the database file",
    async (signal) => {
      const file = join(dir, `sandbox.stopped-${signal.toLowerCase()}.db`);
      const events = new EventEmitter();
      // Next.js's own handler, which is what ends the process.
      events.on(signal, () => undefined);
      registerDbShutdown(events);

      const db = await getDbForEnv({
        sandbox: `stopped-${signal.toLowerCase()}`,
      });
      await writeProbeRows(db, 4);
      expect(await probeRowsInDbFileAlone(file)).toBe(0);

      events.emit(signal);
      // One turn of the event loop: Next.js's cleanup waits on the server
      // closing, which is I/O, so this is the earliest it can exit.
      await setImmediate();

      expect(await probeRowsInDbFileAlone(file)).toBe(4);
      // Requests still draining after the signal keep a working client.
      await expect(db.execute(`SELECT 1`)).resolves.toBeDefined();
    },
  );

  it("a stop while a transaction holds the one connection warns instead of throwing", async () => {
    const file = join(dir, "sandbox.held.db");
    const events = new EventEmitter();
    events.on("SIGINT", () => undefined);
    registerDbShutdown(events);

    const db = await getDbForEnv({ sandbox: "held" });
    const transaction = await db.transaction("write");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      events.emit("SIGINT");
      await setImmediate();

      const held = warn.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes(file));
      expect(held).toHaveLength(1);
      expect(held[0]).toContain("transaction");
    } finally {
      warn.mockRestore();
      await transaction.rollback();
    }
  });

  it("a stop while an outside reader holds an older snapshot warns that the fold is partial", async () => {
    const file = join(dir, "sandbox.partial.db");
    const events = new EventEmitter();
    events.on("SIGINT", () => undefined);
    registerDbShutdown(events);

    const db = await getDbForEnv({ sandbox: "partial" });
    await writeProbeRows(db, 2);
    const reading = await rawClient(file).transaction("read");
    await reading.execute(`SELECT count(*) FROM wal_probe`);
    // Written after the reader's snapshot, so PASSIVE cannot copy it yet.
    await writeProbeRows(db, 2);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      events.emit("SIGINT");
      await setImmediate();

      const partial = warn.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes(file));
      expect(partial).toHaveLength(1);
      expect(partial[0]).toContain("frames in the log");
    } finally {
      warn.mockRestore();
      await reading.rollback();
    }
  });
});
