/**
 * The unit suite must not be able to reach the developer's real `.studio`,
 * and this file is the test that says so.
 *
 * It reproduces the shape of the bug rather than the symptom. #285 was found
 * as one arithmetic failure in tests/unit/dashboard-metrics.test.ts on one
 * machine: `getSyncRunTotals` counted four runs where the test had recorded
 * three, because the fourth was a real row in the developer's live database
 * and the three fixtures had just been INSERTED next to it. The cause was
 * `lib/state-store.ts` and `lib/db.ts` resolving the data dir into a
 * module-level constant. ESM hoists imports above every statement, so any
 * static import chain that reached either module froze the path at `.studio`
 * before `tempDataDir()` on the test's first line could redirect it. The
 * import that armed it was three modules away and added for an unrelated
 * reason (`lib/paypal-api.ts` began importing the store in #277), which is
 * the whole problem: the next one is unpredictable.
 *
 * So the imports below are deliberately STATIC and deliberately reach the
 * store and the database module, and `tempDataDir()` is called after them, as
 * ESM guarantees. Every assertion here fails if a path is ever frozen at
 * import time again. `@/lib/paypal-api` is in the list because it is the
 * exact chain that armed it; the direct imports are there so this test does
 * not quietly stop defending anything the day that chain changes.
 *
 * The stakes are why this is worth a file of its own: `.studio/` holds rows
 * PayPal will not hand back. Subscribers accumulate only from webhook
 * deliveries and cannot be re-fetched, so a suite that writes there can
 * destroy something unrecoverable. `getSyncRunTotals` only added rows; the
 * same binding is used by tests that DELETE.
 */
import { describe, expect, it } from "vitest";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { envDbPath } from "@/lib/db";
import { getConfig, setConfig } from "@/lib/state-store";
import { addSyncRun, getSyncRunTotals } from "@/lib/sync-store";
import { MAX_TRANSACTION_SEARCH_DAYS } from "@/lib/paypal-api";
import { tempDataDir } from "../support/temp-data-dir";

// Every import above is evaluated before this line runs. That is the point.
const dir = tempDataDir("data-dir-isolation", {
  environment: "offline",
  credentials: false,
});

/** The file the frozen constants used to name, whatever this machine holds. */
const REAL_DATA_DIR = join(process.cwd(), ".studio");

describe("the data dir a static import chain saw", () => {
  it("is not the one the module resolves from", () => {
    // The paypal-api import is the chain from #285, kept alive by being
    // used: an import nothing reads is an import a tidy-up deletes, and the
    // day it goes this file stops reproducing the shape it exists for.
    expect(MAX_TRANSACTION_SEARCH_DAYS).toBeGreaterThan(0);
    expect(envDbPath("offline")).toBe(join(dir, "offline.db"));
    expect(envDbPath("offline").startsWith(REAL_DATA_DIR)).toBe(false);
  });

  it("does not get the shared state file", async () => {
    await setConfig("sync_days", "14");

    expect(existsSync(join(dir, "state.json"))).toBe(true);
    const written = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    expect(written.config.sync_days).toBe("14");
    expect(await getConfig("sync_days", "")).toBe("14");
  });

  it("does not get the rows", async () => {
    await addSyncRun({
      id: "isolated-run",
      startedAt: "2026-09-01T00:00:00Z",
      finishedAt: "2026-09-01T00:00:02Z",
      success: true,
      error: null,
      counts: { transactions: 1 },
      kind: "sync",
    });

    expect(existsSync(join(dir, "offline.db"))).toBe(true);
    // One run, not "one plus whatever the developer's database happens to
    // hold" — the exact assertion #285 failed.
    expect(await getSyncRunTotals()).toEqual({
      total: 1,
      succeeded: 1,
      failed: 0,
    });
  });
});

describe("a data dir that moves after the first read", () => {
  it("is followed, so the memo cannot be a frozen path in disguise", async () => {
    // readState() runs on every getDb() call, so the resolved path is
    // memoised. A memo keyed on nothing would be the module-level constant
    // again with extra steps, so a change of STUDIO_DATA_DIR has to miss it.
    const moved = mkdtempSync(join(tmpdir(), "studio-data-dir-moved-"));
    const original = process.env.STUDIO_DATA_DIR;
    try {
      process.env.STUDIO_DATA_DIR = moved;
      await setConfig("written_after_the_move", "yes");
      expect(existsSync(join(moved, "state.json"))).toBe(true);
      expect(await getConfig("written_after_the_move", "")).toBe("yes");
    } finally {
      process.env.STUDIO_DATA_DIR = original;
    }

    // And the original directory never heard about it.
    expect(await getConfig("written_after_the_move", "absent")).toBe("absent");
    expect(existsSync(join(dir, "state.json"))).toBe(true);
    rmSync(moved, { recursive: true, force: true });
  });

  it("is not confused with another dir's state file of the same age", async () => {
    // The parsed-state cache is keyed on the file's mtime as well as its
    // path, and two state files in two directories can genuinely share an
    // mtime to the millisecond. With the path left out of that key, one
    // directory's state answers for the other's.
    const twin = mkdtempSync(join(tmpdir(), "studio-data-dir-twin-"));
    const original = process.env.STUDIO_DATA_DIR;
    try {
      await setConfig("owner", "first");
      process.env.STUDIO_DATA_DIR = twin;
      await setConfig("owner", "twin");

      const stamp = new Date("2026-09-07T00:00:00Z");
      utimesSync(join(dir, "state.json"), stamp, stamp);
      utimesSync(join(twin, "state.json"), stamp, stamp);

      expect(await getConfig("owner", "")).toBe("twin");
      process.env.STUDIO_DATA_DIR = original;
      expect(await getConfig("owner", "")).toBe("first");
    } finally {
      process.env.STUDIO_DATA_DIR = original;
    }
    rmSync(twin, { recursive: true, force: true });
  });
});

describe("the libSQL guard", () => {
  it("refuses a database outside the test's data directory", () => {
    const outside = join(REAL_DATA_DIR, "offline.db");
    let message = "";
    try {
      createClient({ url: `file:${outside}` });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }

    // The path AND the test, because a guard that only throws leaves the
    // developer hunting for which of 174 files did it.
    expect(message).toContain(outside);
    expect(message).toContain("outside the test's data directory");
    expect(message).toContain("refuses a database outside");
  });

  it("refuses one with no temp data dir set at all", () => {
    const original = process.env.STUDIO_DATA_DIR;
    delete process.env.STUDIO_DATA_DIR;
    try {
      expect(() =>
        createClient({ url: `file:${join(dir, "any.db")}` }),
      ).toThrow(/no STUDIO_DATA_DIR is set/);
    } finally {
      process.env.STUDIO_DATA_DIR = original;
    }
  });

  it("opens one inside it", async () => {
    const client = createClient({ url: `file:${join(dir, "guarded.db")}` });
    try {
      await client.execute("CREATE TABLE probe (id TEXT PRIMARY KEY)");
      await client.execute("INSERT INTO probe (id) VALUES ('ok')");
      expect((await client.execute("SELECT id FROM probe")).rows).toHaveLength(
        1,
      );
    } finally {
      client.close();
    }
  });
});
