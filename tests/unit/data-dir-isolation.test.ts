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
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { open as openFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { createClient as createNodeClient } from "@libsql/client/node";
import { dataDir } from "@/lib/env-flags";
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

  it("gets its own DATABASE, not the client cached for the previous dir", async () => {
    // Both cases above go through setConfig/getConfig only, which never call
    // getDb() — so a connection cache keyed on the file's BASENAME passed
    // them, and the whole unit project, while handing the `offline.db` opened
    // against one data dir straight back to a caller asking for another.
    // That is the frozen-path bug of #285 rebuilt inside the cache, and no
    // guard can see it: the open that would be refused is the one that never
    // happens.
    await addSyncRun({
      id: "before-the-move",
      startedAt: "2026-09-02T00:00:00Z",
      finishedAt: "2026-09-02T00:00:02Z",
      success: true,
      error: null,
      counts: { transactions: 1 },
      kind: "sync",
    });
    const seeded = await getSyncRunTotals();
    expect(seeded.total).toBeGreaterThan(0);

    const moved = mkdtempSync(join(tmpdir(), "studio-db-moved-"));
    const original = process.env.STUDIO_DATA_DIR;
    try {
      process.env.STUDIO_DATA_DIR = moved;
      // An empty database, and a file that only a real open could create.
      expect(await getSyncRunTotals()).toEqual({
        total: 0,
        succeeded: 0,
        failed: 0,
      });
      expect(existsSync(join(moved, "offline.db"))).toBe(true);
    } finally {
      process.env.STUDIO_DATA_DIR = original;
    }

    // And the rows in the first dir were never touched by any of it.
    expect(await getSyncRunTotals()).toEqual(seeded);
    rmSync(moved, { recursive: true, force: true });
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

  it("refuses the explicit Node entrypoint too", () => {
    const outside = join(
      REAL_DATA_DIR,
      "guard-must-fail-before-node-client",
      "offline.db",
    );

    expect(() => createNodeClient({ url: `file:${outside}` })).toThrow(outside);
    expect(() => createNodeClient({ url: `file:${outside}` })).toThrow(
      "refuses the explicit Node entrypoint",
    );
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

describe("the filesystem guard", () => {
  it("refuses a direct file open under the real data directory", () => {
    const outside = join(REAL_DATA_DIR, "guard-must-fail-before-open.db");
    let message = "";
    try {
      openSync(outside, "r");
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }

    expect(message).toContain(outside);
    expect(message).toContain("refuses a direct file open");
  });

  it.each([
    ["Buffer", Buffer.from(join(REAL_DATA_DIR, "guard-buffer-open.db"))],
    ["file URL", pathToFileURL(join(REAL_DATA_DIR, "guard-url-open.db"))],
  ])("refuses a %s path under the real data directory", (kind, path) => {
    let message = "";
    try {
      openSync(path, "r");
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }

    expect(message).toContain(
      join(
        REAL_DATA_DIR,
        `guard-${kind === "Buffer" ? "buffer" : "url"}-open.db`,
      ),
    );
    expect(message).toContain(`refuses a ${kind} path`);
  });

  it("refuses a promise file open under the real data directory", async () => {
    const outside = join(REAL_DATA_DIR, "guard-must-reject-before-open.db");
    const attempt = Promise.resolve().then(() => openFile(outside, "r"));

    await expect(attempt).rejects.toThrow(outside);
    await expect(attempt).rejects.toThrow("refuses a promise file open");
  });

  it("refuses a state file write before reaching disk", () => {
    // The missing parent keeps this non-destructive even if the guard is
    // removed: unguarded Node would answer ENOENT rather than create a file.
    const stateFile = join(
      REAL_DATA_DIR,
      "guard-must-fail-before-write",
      "state.json",
    );

    expect(() => writeFileSync(stateFile, "{}")).toThrow(stateFile);
    expect(() => writeFileSync(stateFile, "{}")).toThrow(
      "refuses a state file write",
    );
  });

  it("allows a direct file open inside the temporary data directory", () => {
    const allowed = join(dir, "direct-open.txt");
    const descriptor = openSync(allowed, "w");
    closeSync(descriptor);

    expect(existsSync(allowed)).toBe(true);
  });
});

describe("the data-dir guard", () => {
  // The other half, and the one the census missed: the libSQL guard only
  // fires when a database is OPENED, so it counted database openers and
  // nothing else. Three unit files were reading the developer's real
  // state.json through readState() with no temp data dir, and two of them
  // RENAMED it — an unparseable file is moved aside as
  // `state.json.corrupt-<stamp>`, so a green run could leave their plaintext
  // credential profiles under a name nothing looks for. This guard fires on
  // the RESOLUTION, before the read or the write that uses it.
  it("refuses the real data dir when no temp one is set", () => {
    const original = process.env.STUDIO_DATA_DIR;
    delete process.env.STUDIO_DATA_DIR;
    let message = "";
    try {
      dataDir();
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    } finally {
      process.env.STUDIO_DATA_DIR = original;
    }

    expect(message).toContain(REAL_DATA_DIR);
    expect(message).toContain("no STUDIO_DATA_DIR is set");
    expect(message).toContain("refuses the real data dir");
  });

  it("refuses one pointed at the real .studio", () => {
    // The check is "under the temp root", not "inside STUDIO_DATA_DIR": a
    // test that pointed the variable at `.studio` would otherwise pass its
    // own check and be given exactly what the guard exists to withhold.
    const original = process.env.STUDIO_DATA_DIR;
    process.env.STUDIO_DATA_DIR = REAL_DATA_DIR;
    try {
      expect(() => dataDir()).toThrow(/must be a throwaway one/);
    } finally {
      process.env.STUDIO_DATA_DIR = original;
    }
  });

  it("answers with the temp one this file asked for", () => {
    expect(dataDir()).toBe(dir);
  });
});
