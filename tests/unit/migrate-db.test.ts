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
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sandboxDbFile,
  tempDataDir,
  TEST_PROFILE_ID,
} from "../support/temp-data-dir";
import {
  clearStoredProfiles,
  restoreStoredProfile,
} from "../support/credential-profiles";

const dir = tempDataDir("migrate", { environment: null, credentials: true });
const LEGACY = join(dir, "events.db");
const STATE = join(dir, "state.json");

// Seed a realistic legacy file BEFORE the module under test loads: it persisted
// data_source="real" and a sync window, and holds one subscriber.
beforeAll(async () => {
  const legacy = createClient({ url: `file:${LEGACY}` });
  await legacy.batch(
    [
      `CREATE TABLE paypal_emulator_config (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
      `INSERT INTO paypal_emulator_config (key, value) VALUES ('data_source', 'real')`,
      `INSERT INTO paypal_emulator_config (key, value) VALUES ('sync_days', '14')`,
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

    // data_source was "real", and a profile is stored → that profile's file.
    expect(result).toEqual({
      migrated: true,
      adoptedAs: { sandbox: TEST_PROFILE_ID },
    });

    // The legacy file is gone (renamed, not copied or deleted) and the active
    // profile's file now exists under its own name.
    expect(existsSync(LEGACY)).toBe(false);
    expect(existsSync(join(dir, sandboxDbFile(TEST_PROFILE_ID)))).toBe(true);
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
    const db = await getDbForEnv({ sandbox: TEST_PROFILE_ID });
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
  afterAll(async () => {
    delete process.env.PAYPAL_EMULATOR_OFFLINE;
    await restoreStoredProfile();
  });

  it("maps mock → offline, real → the active profile, and honours the no-profile case", async () => {
    const { envForDataSource } = await import("@/lib/state-store");

    // A stored profile and no offline pin: sandbox is reachable.
    await restoreStoredProfile();
    expect(envForDataSource("mock")).toBe("offline");
    expect(envForDataSource("real")).toEqual({ sandbox: TEST_PROFILE_ID });
    // A profile, never chose mock.
    expect(envForDataSource(null)).toEqual({ sandbox: TEST_PROFILE_ID });

    // A live-declaring process: `assertNoLiveIntent` refuses that boot, but
    // this file imports the mapping directly rather than going through
    // instrumentation's `register()` — as does anything else that reaches
    // `envForDataSource` — so the mapping itself has to have no live answer
    // to give. (tests/unit/env-credentials-inert.test.ts is the file that
    // exercises the real boot hook.) This is the assertion that says no code
    // path can open a live.db (#274): the value the deleted branch keyed on
    // now resolves the sandbox file like any other.
    process.env.PAYPAL_ENVIRONMENT = "live";
    expect(envForDataSource("real")).toEqual({ sandbox: TEST_PROFILE_ID });
    expect(envForDataSource("mock")).toBe("offline"); // mock always offline
    expect(envForDataSource(null)).toEqual({ sandbox: TEST_PROFILE_ID });
    delete process.env.PAYPAL_ENVIRONMENT;

    // PAYPAL_EMULATOR_OFFLINE pins offline over a perfectly usable profile — the one
    // input that replaced PAYPAL_ENVIRONMENT=offline.
    process.env.PAYPAL_EMULATOR_OFFLINE = "1";
    expect(envForDataSource("real")).toBe("offline");
    expect(envForDataSource(null)).toBe("offline");
    delete process.env.PAYPAL_EMULATOR_OFFLINE;

    // No stored profile → always offline, whatever the data source says.
    // There is no `.env.local` pair left to fall back to.
    await clearStoredProfiles();
    expect(envForDataSource("real")).toBe("offline");
    expect(envForDataSource(null)).toBe("offline");
  });
});

describe("the adoption memo", () => {
  it("re-runs for a data dir it has not seen yet", async () => {
    // It used to be ONE process-wide promise keyed on nothing, so once the
    // adoption above had run, a legacy events.db in any LATER data dir was
    // invisible: the frozen-path bug of #285 in the last place lib/db.ts
    // still had one. A server never moves its data dir, which is why this
    // was harmless and why nothing caught it.
    // Deferred like every other case in this file: the module has to load
    // after `beforeAll` has written the legacy file, and a static import
    // would be hoisted above it.
    const { migrateLegacyDb } = await import("@/lib/db");
    const second = mkdtempSync(
      join(tmpdir(), "paypal-emulator-migrate-second-"),
    );
    const original = process.env.PAYPAL_EMULATOR_DATA_DIR;
    try {
      process.env.PAYPAL_EMULATOR_DATA_DIR = second;
      const legacy = createClient({ url: `file:${join(second, "events.db")}` });
      await legacy.batch(
        [
          `CREATE TABLE paypal_emulator_config (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
          `INSERT INTO paypal_emulator_config (key, value) VALUES ('sync_days', '7')`,
        ],
        "write",
      );
      legacy.close();

      // No profile is stored in this dir, so the adoption lands on offline.
      expect(await migrateLegacyDb()).toEqual({
        migrated: true,
        adoptedAs: "offline",
      });
      expect(existsSync(join(second, "events.db"))).toBe(false);
      expect(existsSync(join(second, "offline.db"))).toBe(true);
      // And the settings moved into THIS dir's state file.
      const state = JSON.parse(
        readFileSync(join(second, "state.json"), "utf8"),
      ) as { config: Record<string, string> };
      expect(state.config.sync_days).toBe("7");
    } finally {
      process.env.PAYPAL_EMULATOR_DATA_DIR = original;
      rmSync(second, { recursive: true, force: true });
    }
  });
});
