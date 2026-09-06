/**
 * Migration/adoption tests for the per-environment database layout.
 *
 * The headline guarantee under test: a legacy single-file events.db is never
 * discarded on the switch to per-env files — it is ADOPTED as the file for
 * whatever data source it had persisted, preserving records (subscribers
 * especially) that PayPal can never hand back.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@libsql/client";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tempDataDir } from "../support/temp-data-dir";

const dir = tempDataDir("migrate", { environment: null, credentials: true });
const LEGACY = join(dir, "events.db");
const STATE = join(dir, "state.json");

// Seed a realistic legacy file BEFORE the module under test loads: it persisted
// data_source="real" and a sync window, and holds one subscriber.
beforeAll(async () => {
  const legacy = createClient({ url: `file:${LEGACY}` });
  await legacy.batch(
    [
      `CREATE TABLE studio_config (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
      `INSERT INTO studio_config (key, value) VALUES ('data_source', 'real')`,
      `INSERT INTO studio_config (key, value) VALUES ('sync_days', '14')`,
      `CREATE TABLE subscribers (
        id TEXT PRIMARY KEY, plan_id TEXT, plan_name TEXT, email TEXT,
        status TEXT, next_billing_date TEXT, amount REAL, currency TEXT,
        trial_ends_at TEXT, created_at TEXT, raw TEXT
      )`,
      `INSERT INTO subscribers (id, email, status, created_at)
         VALUES ('I-REALSUB01', 'real@customer.example', 'ACTIVE', '2026-08-01T00:00:00Z')`,
    ],
    "write",
  );
  legacy.close();
});

describe("migrateLegacyDb — legacy events.db adoption", () => {
  it("adopts events.db as the file for its persisted data source", async () => {
    const { migrateLegacyDb } = await import("@/lib/db");
    const result = await migrateLegacyDb();

    // data_source was "real", and credentials are present → sandbox
    expect(result).toEqual({ migrated: true, adoptedAs: "sandbox" });

    // The legacy file is gone (renamed, not copied or deleted) and the sandbox
    // file now exists.
    expect(existsSync(LEGACY)).toBe(false);
    expect(existsSync(join(dir, "sandbox.db"))).toBe(true);
    // The other environment starts fresh — no file until first opened.
    expect(existsSync(join(dir, "offline.db"))).toBe(false);
  });

  it("moves the data source + shared settings into state.json", async () => {
    const state = JSON.parse(readFileSync(STATE, "utf8")) as {
      dataSource: string | null;
      config: Record<string, string>;
    };
    expect(state.dataSource).toBe("real");
    expect(state.config.sync_days).toBe("14");
    // The moved data_source key is not left behind in the generic config bag.
    expect(state.config.data_source).toBeUndefined();
  });

  it("preserves the adopted file's subscribers (unrecoverable data)", async () => {
    const { getDbForEnv } = await import("@/lib/db");
    const db = await getDbForEnv("sandbox");
    const res = await db.execute(`SELECT email FROM subscribers`);
    expect(res.rows.map((r) => String(r.email))).toEqual([
      "real@customer.example",
    ]);
  });

  it("is idempotent — a second run is a no-op", async () => {
    const { migrateLegacyDb } = await import("@/lib/db");
    expect(await migrateLegacyDb()).toEqual({ migrated: false });
  });
});

describe("envForDataSource — data source → database file mapping", () => {
  const save = { ...process.env };
  afterAll(() => {
    process.env.PAYPAL_CLIENT_ID = save.PAYPAL_CLIENT_ID;
    process.env.PAYPAL_CLIENT_SECRET = save.PAYPAL_CLIENT_SECRET;
    if (save.PAYPAL_ENVIRONMENT === undefined)
      delete process.env.PAYPAL_ENVIRONMENT;
    else process.env.PAYPAL_ENVIRONMENT = save.PAYPAL_ENVIRONMENT;
  });

  it("maps mock → offline and real → sandbox, never live, and honours the no-creds case", async () => {
    const { envForDataSource } = await import("@/lib/state-store");

    // Credentials present, environment defaults to sandbox.
    process.env.PAYPAL_CLIENT_ID = "id";
    process.env.PAYPAL_CLIENT_SECRET = "secret";
    delete process.env.PAYPAL_ENVIRONMENT;
    expect(envForDataSource("mock")).toBe("offline");
    expect(envForDataSource("real")).toBe("sandbox");
    expect(envForDataSource(null)).toBe("sandbox"); // creds, never chose mock

    // A live-declaring process: `assertNoLiveIntent` refuses that boot, but
    // a vitest process never runs the instrumentation hook and neither does
    // anything else that imports this mapping directly — so the mapping
    // itself has to have no live answer to give. This is the assertion that
    // says no code path can open a live.db (#274): the value the deleted
    // branch keyed on now resolves the sandbox file like any other.
    process.env.PAYPAL_ENVIRONMENT = "live";
    expect(envForDataSource("real")).toBe("sandbox");
    expect(envForDataSource("mock")).toBe("offline"); // mock always offline
    expect(envForDataSource(null)).toBe("sandbox");

    // No credentials → always offline, whatever the data source says.
    delete process.env.PAYPAL_ENVIRONMENT;
    process.env.PAYPAL_CLIENT_ID = "";
    process.env.PAYPAL_CLIENT_SECRET = "";
    expect(envForDataSource("real")).toBe("offline");
    expect(envForDataSource(null)).toBe("offline");
  });
});
