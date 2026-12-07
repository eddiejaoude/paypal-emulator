/**
 * The unit suite must not be able to reach the developer's real `.paypal-emulator`,
 * and this file is the test that says so.
 *
 * It reproduces the shape of the bug rather than the symptom. #285 was found
 * as one arithmetic failure in tests/unit/dashboard-metrics.test.ts on one
 * machine: `getSyncRunTotals` counted four runs where the test had recorded
 * three, because the fourth was a real row in the developer's live database
 * and the three fixtures had just been INSERTED next to it. The cause was
 * `lib/state-store.ts` and `lib/db.ts` resolving the data dir into a
 * module-level constant. ESM hoists imports above every statement, so any
 * static import chain that reached either module froze the path at `.paypal-emulator`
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
 * The stakes are why this is worth a file of its own: `.paypal-emulator/` holds rows
 * PayPal will not hand back. Subscribers accumulate only from webhook
 * deliveries and cannot be re-fetched, so a suite that writes there can
 * destroy something unrecoverable. `getSyncRunTotals` only added rows; the
 * same binding is used by tests that DELETE.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { exec, execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  closeSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { open as openFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { basename, join, relative } from "node:path";
import { createClient } from "@libsql/client";
import { createClient as createNodeClient } from "@libsql/client/node";
import { createClient as createSqlite3Client } from "@libsql/client/sqlite3";
import { dataDir } from "@/lib/env-flags";
import { envDbPath } from "@/lib/db";
import { getConfig, setConfig } from "@/lib/state-store";
import { addSyncRun, getSyncRunTotals } from "@/lib/sync-store";
import { MAX_TRANSACTION_SEARCH_DAYS } from "@/lib/paypal-api";
import {
  QUARANTINE_DATA_DIR,
  refuseChildDataDir,
} from "../stubs/data-dir-check";
import { tempDataDir } from "../support/temp-data-dir";

// Every import above is evaluated before this line runs. That is the point.
const dir = tempDataDir("data-dir-isolation", {
  environment: "offline",
  credentials: false,
});

/** The file the frozen constants used to name, whatever this machine holds. */
const REAL_DATA_DIR = join(process.cwd(), ".paypal-emulator");

/**
 * Run something a guard must refuse, and split the refusal at its
 * `Reached from` line. `head` is the subject and the reason, `reachedFrom`
 * names the test and its file. Asserting on the halves apart matters because
 * `reachedFrom` echoes the test's title, so a title that repeats the reason
 * passes a whole-message check whatever the reason was (#1465).
 */
function refusalParts(run: () => unknown): {
  head: string;
  reachedFrom: string;
} {
  try {
    run();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const [head = "", reachedFrom = ""] = message.split(".\n  Reached from: ");
    return { head, reachedFrom };
  }
  throw new Error("Expected a refusal, and nothing was thrown");
}

/**
 * Run `fn` in the #1462 layout: the temp root and the data dir are both the
 * checkout root, so the data dir contains the real `.paypal-emulator` and
 * only the guard's reading of the file's own path stands between them.
 */
function inCheckoutLayout(fn: () => void): void {
  const originalTmp = process.env.TMPDIR;
  const originalDir = process.env.PAYPAL_EMULATOR_DATA_DIR;
  process.env.TMPDIR = process.cwd();
  process.env.PAYPAL_EMULATOR_DATA_DIR = process.cwd();
  try {
    fn();
  } finally {
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
    process.env.PAYPAL_EMULATOR_DATA_DIR = originalDir;
  }
}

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
      trigger: "manual",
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
    // again with extra steps, so a change of PAYPAL_EMULATOR_DATA_DIR has to miss it.
    const moved = mkdtempSync(
      join(tmpdir(), "paypal-emulator-data-dir-moved-"),
    );
    const original = process.env.PAYPAL_EMULATOR_DATA_DIR;
    try {
      process.env.PAYPAL_EMULATOR_DATA_DIR = moved;
      await setConfig("written_after_the_move", "yes");
      expect(existsSync(join(moved, "state.json"))).toBe(true);
      expect(await getConfig("written_after_the_move", "")).toBe("yes");
    } finally {
      process.env.PAYPAL_EMULATOR_DATA_DIR = original;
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
    const twin = mkdtempSync(join(tmpdir(), "paypal-emulator-data-dir-twin-"));
    const original = process.env.PAYPAL_EMULATOR_DATA_DIR;
    try {
      await setConfig("owner", "first");
      process.env.PAYPAL_EMULATOR_DATA_DIR = twin;
      await setConfig("owner", "twin");

      const stamp = new Date("2026-09-07T00:00:00Z");
      utimesSync(join(dir, "state.json"), stamp, stamp);
      utimesSync(join(twin, "state.json"), stamp, stamp);

      expect(await getConfig("owner", "")).toBe("twin");
      process.env.PAYPAL_EMULATOR_DATA_DIR = original;
      expect(await getConfig("owner", "")).toBe("first");
    } finally {
      process.env.PAYPAL_EMULATOR_DATA_DIR = original;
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
      trigger: "manual",
    });
    const seeded = await getSyncRunTotals();
    expect(seeded.total).toBeGreaterThan(0);

    const moved = mkdtempSync(join(tmpdir(), "paypal-emulator-db-moved-"));
    const original = process.env.PAYPAL_EMULATOR_DATA_DIR;
    try {
      process.env.PAYPAL_EMULATOR_DATA_DIR = moved;
      // An empty database, and a file that only a real open could create.
      expect(await getSyncRunTotals()).toEqual({
        total: 0,
        succeeded: 0,
        failed: 0,
      });
      expect(existsSync(join(moved, "offline.db"))).toBe(true);
    } finally {
      process.env.PAYPAL_EMULATOR_DATA_DIR = original;
    }

    // And the rows in the first dir were never touched by any of it.
    expect(await getSyncRunTotals()).toEqual(seeded);
    rmSync(moved, { recursive: true, force: true });
  });
});

describe("the libSQL guard", () => {
  it("refuses a database outside the test's data directory", () => {
    // The parent directory stays absent, so an inert guard fails on libSQL's
    // own error and cannot open or create anything in the real directory
    // (#1467).
    const outside = join(
      REAL_DATA_DIR,
      "guard-must-fail-before-open",
      "offline.db",
    );
    const { head, reachedFrom } = refusalParts(() =>
      createClient({ url: `file:${outside}` }),
    );

    // The path AND the test, because a guard that only throws leaves the
    // developer hunting for which of 174 files did it. The reason is read
    // from the head alone: this title repeats it (#1465).
    expect(head).toContain(outside);
    expect(head).toContain("outside the test's data directory");
    expect(reachedFrom).toContain("refuses a database outside");
  });

  it("refuses one beside the data directory, by containment alone", () => {
    // Not under the real directory, so the real-directory step that ends
    // refuse() cannot answer for it, and its name starts with the data
    // directory's, so the prefix test keeps its separator. The reason carries
    // the data directory, which no title can echo (#1465). The parent
    // directory stays absent, so an inert guard cannot create a file.
    const beside = join(`${dir}-beside`, "offline.db");

    expect(() => createClient({ url: `file:${beside}` })).toThrow(
      `it is outside the test's data directory ${dir}`,
    );
  });

  // libSQL reads a url before it opens anything: `expandConfig` in
  // @libsql/core lowercases the scheme and percent-decodes the path. So each
  // spelling below opens exactly what its decoded form opens and must be
  // refused for the same reason, path included (#1466). Every parent stays
  // absent, so an inert guard fails on libSQL's own error and creates nothing.
  it.each([
    {
      spelling: "%2E%2E",
      written: `file:${dir}/%2E%2E/${basename(dir)}-beside/offline.db`,
      decoded: `file:${dir}/../${basename(dir)}-beside/offline.db`,
    },
    {
      spelling: "FILE:",
      written: `FILE:${dir}-beside/offline.db`,
      decoded: `file:${dir}-beside/offline.db`,
    },
  ])(
    "refuses a $spelling url for the same reason as its decoded form",
    ({ written, decoded }) => {
      const { head } = refusalParts(() => createClient({ url: written }));

      expect(head).toContain(`it is outside the test's data directory ${dir}`);
      expect(head).toBe(
        refusalParts(() => createClient({ url: decoded })).head,
      );
    },
  );

  it("refuses a %2E url that decodes to the real data directory", () => {
    // `%2Epaypal-emulator` is a name inside the data dir as written and the
    // real directory once decoded.
    inCheckoutLayout(() => {
      const target = join("guard-must-fail-before-open", "offline.db");
      const { head } = refusalParts(() =>
        createClient({
          url: `file:${process.cwd()}/%2Epaypal-emulator/${target}`,
        }),
      );

      // The reason refuse() gives after reading the decoded path, not the
      // data-dir check's, which also says "real data directory" and never
      // reads the path at all (review of #1478).
      expect(head).toContain(
        "it is inside the repository's real data directory",
      );
      expect(head).toBe(
        refusalParts(() =>
          createClient({ url: `file:${join(REAL_DATA_DIR, target)}` }),
        ).head,
      );
    });
  });

  it("refuses a path that is itself a file: url", () => {
    // libSQL's native handle opens with SQLite URI filenames on, so it reads
    // the path `file:<real dir>/...` as a second url and opens the real
    // directory, while resolve() reads it as `<cwd>/file:<real dir>/...`,
    // a name inside the data dir (review of #1478).
    inCheckoutLayout(() => {
      const target = join(
        REAL_DATA_DIR,
        "guard-must-fail-before-open",
        "offline.db",
      );
      const { head } = refusalParts(() =>
        createClient({ url: `file:file:${target}` }),
      );

      expect(head).toContain("its path is itself a file: url");
    });
  });

  it("refuses one with no temp data dir set at all", () => {
    const original = process.env.PAYPAL_EMULATOR_DATA_DIR;
    delete process.env.PAYPAL_EMULATOR_DATA_DIR;
    try {
      expect(() =>
        createClient({ url: `file:${join(dir, "any.db")}` }),
      ).toThrow(/no PAYPAL_EMULATOR_DATA_DIR is set/);
    } finally {
      process.env.PAYPAL_EMULATOR_DATA_DIR = original;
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

  it("refuses the native sqlite3 entrypoint, which no fs guard can see", () => {
    // The entrypoint `.` and `/node` hand a `file:` url to. It opens the
    // database through libSQL's own native handle, so neither the filesystem
    // guard nor `dataDir()` ever sees the path: an import of it used to be
    // the one local open nothing in this suite checked. The parent directory
    // stays absent, so an inert guard cannot create a file (#1467).
    const outside = join(
      REAL_DATA_DIR,
      "guard-must-fail-before-sqlite3",
      "offline.db",
    );

    expect(() => createSqlite3Client({ url: `file:${outside}` })).toThrow(
      outside,
    );
    expect(() => createSqlite3Client({ url: `file:${outside}` })).toThrow(
      "refuses the native sqlite3 entrypoint",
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

  it("refuses the second implementation hanging off a guarded function", () => {
    // `realpathSync.native` is a property of the function the guard wraps,
    // and a Proxy forwards property reads to its target: reading it used to
    // hand back the unwrapped implementation, which is a guard with a
    // documented way around it.
    const outside = join(REAL_DATA_DIR, "guard-must-fail-before-realpath.db");

    expect(() => realpathSync.native(outside)).toThrow(outside);
    expect(() => realpathSync.native(outside)).toThrow(
      "refuses the second implementation",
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
    const original = process.env.PAYPAL_EMULATOR_DATA_DIR;
    delete process.env.PAYPAL_EMULATOR_DATA_DIR;
    let message = "";
    try {
      dataDir();
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    } finally {
      process.env.PAYPAL_EMULATOR_DATA_DIR = original;
    }

    expect(message).toContain(REAL_DATA_DIR);
    expect(message).toContain("no PAYPAL_EMULATOR_DATA_DIR is set");
    expect(message).toContain("refuses the real data dir");
  });

  it("refuses one pointed at the real .paypal-emulator", () => {
    // Refused by name, whatever the temp root is: a test that pointed the
    // variable at `.paypal-emulator` would otherwise be given exactly what the
    // guard exists to withhold.
    const original = process.env.PAYPAL_EMULATOR_DATA_DIR;
    process.env.PAYPAL_EMULATOR_DATA_DIR = REAL_DATA_DIR;
    try {
      expect(() => dataDir()).toThrow(/must be a throwaway one/);
    } finally {
      process.env.PAYPAL_EMULATOR_DATA_DIR = original;
    }
  });

  it("refuses one that is neither the real one nor under the temp root", () => {
    // The temp-root rule on its own. Every other refusal here passes the real
    // directory, which the rule above answers by name, so without this case
    // deleting the temp-root check fails nothing (review of #1463). TMPDIR is
    // pinned so the answer does not depend on where this machine's temp root
    // or the checkout is. The refused directory is named after the temp root,
    // so the prefix test keeps its separator: without `+ sep`,
    // `temp-root-elsewhere` would pass as under `temp-root` (#1468).
    const originalTmp = process.env.TMPDIR;
    const originalDir = process.env.PAYPAL_EMULATOR_DATA_DIR;
    process.env.TMPDIR = join(dir, "temp-root");
    process.env.PAYPAL_EMULATOR_DATA_DIR = join(dir, "temp-root-elsewhere");
    try {
      expect(() => dataDir()).toThrow(/which is not under/);
      expect(refuseChildDataDir(join(dir, "temp-root-elsewhere"))).toMatch(
        /which is not under/,
      );
      expect(
        refuseChildDataDir(join(dir, "temp-root", "throwaway")),
      ).toBeNull();
    } finally {
      if (originalTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = originalTmp;
      process.env.PAYPAL_EMULATOR_DATA_DIR = originalDir;
    }
  });

  it("refuses the real one when the temp root contains the checkout (#1462)", () => {
    // CI's populated gate runs this suite from a worktree under /tmp, so the
    // temp root CONTAINS the checkout and its `.paypal-emulator`, and "under
    // the temp root" alone let the real directory through. Pointing TMPDIR at
    // the checkout itself recreates that on any machine, a checkout whose
    // parent is `/` included: macOS otherwise hides it, because tmpdir() is
    // the /var/folders symlink while cwd is the resolved /private/var path.
    const originalTmp = process.env.TMPDIR;
    const originalDir = process.env.PAYPAL_EMULATOR_DATA_DIR;
    process.env.TMPDIR = process.cwd();
    process.env.PAYPAL_EMULATOR_DATA_DIR = REAL_DATA_DIR;
    try {
      // The precondition the bug needs, so this cannot pass vacuously.
      expect(REAL_DATA_DIR.startsWith(`${tmpdir()}/`)).toBe(true);
      expect(() => dataDir()).toThrow(
        /the repository's real data directory\. A test's data directory must be a throwaway one/,
      );
      expect(refuseChildDataDir(REAL_DATA_DIR)).toMatch(/real data directory/);
      expect(refuseChildDataDir(join(REAL_DATA_DIR, "live"))).toMatch(
        /real data directory/,
      );
      // A data dir that CONTAINS the real one (here the checkout root, which
      // is the temp root) passes checkDataDir, so the libSQL guard has to
      // refuse the real directory by the file's own path too. The parent
      // directory stays absent, so an inert guard cannot create a file.
      process.env.PAYPAL_EMULATOR_DATA_DIR = process.cwd();
      expect(() =>
        createClient({
          url: `file:${join(REAL_DATA_DIR, "guard-must-fail-before-open", "offline.db")}`,
        }),
      ).toThrow(/Refusing to open the database .*real data directory/);
      // The permissive half under the same temp root: the disposable e2e
      // directory beside the real one, whose name starts with the real one's,
      // is still a throwaway one. So the fix refuses the real directory, not
      // everything near it, and the prefix test keeps its separator.
      expect(refuseChildDataDir(`${REAL_DATA_DIR}-e2e`)).toBeNull();
    } finally {
      if (originalTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = originalTmp;
      process.env.PAYPAL_EMULATOR_DATA_DIR = originalDir;
    }
  });

  it("answers with the temp one this file asked for", () => {
    expect(dataDir()).toBe(dir);
  });

  it("refuses one left at the quarantine directory", () => {
    // What a file that never called tempDataDir() inherits, since
    // tests/setup.ts points every file at the quarantine before it runs. It
    // is under the temp root, so it passes the throwaway check and has to be
    // refused by name: the alternative is a file with no data dir of its own
    // quietly sharing one with every other file in the worker.
    const original = process.env.PAYPAL_EMULATOR_DATA_DIR;
    process.env.PAYPAL_EMULATOR_DATA_DIR = QUARANTINE_DATA_DIR;
    try {
      expect(() => dataDir()).toThrow(/quarantine directory/);
      expect(() => dataDir()).toThrow(/call tempDataDir\(\)/);
    } finally {
      process.env.PAYPAL_EMULATOR_DATA_DIR = original;
    }
  });

  it("refuses a file inside the quarantine directory as well", () => {
    const original = process.env.PAYPAL_EMULATOR_DATA_DIR;
    process.env.PAYPAL_EMULATOR_DATA_DIR = join(QUARANTINE_DATA_DIR, "nested");
    try {
      expect(() => dataDir()).toThrow(/quarantine directory/);
    } finally {
      process.env.PAYPAL_EMULATOR_DATA_DIR = original;
    }
  });
});

describe("a blank PAYPAL_EMULATOR_DATA_DIR", () => {
  // Set but blank was the one case `dataDir()` still turned into a path.
  // `"   "` resolved to `<cwd>/   ` and `mkdirSync` created it, so every
  // database, state.json and the offline signing key went into a directory
  // named after whitespace, in whatever the working directory was, and
  // nothing said so. `""` used to mean the default, because the read was
  // `process.env.PAYPAL_EMULATOR_DATA_DIR || ".paypal-emulator"`; it is refused now, so the
  // three path variables answer the same question the same way (#368).
  const original = process.env.PAYPAL_EMULATOR_DATA_DIR;
  afterEach(() => {
    if (original === undefined) delete process.env.PAYPAL_EMULATOR_DATA_DIR;
    else process.env.PAYPAL_EMULATOR_DATA_DIR = original;
  });

  it.each([
    ["whitespace", "   "],
    ["empty", ""],
    ["a tab", "\t"],
  ])("is refused when it is %s, by name", (_label, value) => {
    process.env.PAYPAL_EMULATOR_DATA_DIR = value;
    // The variable is named, and the sentence is the override's rather than
    // the test guard's: the guard only ever sees a resolved directory, so a
    // value this one lets through would be reported as "not under the temp
    // root" and the developer would be told to call tempDataDir().
    expect(() => dataDir()).toThrow(
      /PAYPAL_EMULATOR_DATA_DIR is set to a blank value/,
    );
    expect(() => dataDir()).not.toThrow(/tempDataDir/);
    // And the old symptom is absent: nothing in the working directory is
    // named after whitespace, which is what `<cwd>/   ` was.
    expect(
      readdirSync(process.cwd()).filter((name) => name.trim() === ""),
    ).toEqual([]);
  });

  it("still answers with a real directory, absolute or relative", () => {
    // The control, and it is two claims: a refusal that fired on everything
    // would pass the cases above unchanged. The absolute one is what the e2e
    // suite and `tempDataDir` give it; the relative one is what a developer
    // writes in `.env.local`, and it resolves against the working directory
    // rather than being rejected for not looking absolute.
    process.env.PAYPAL_EMULATOR_DATA_DIR = dir;
    expect(dataDir()).toBe(dir);

    const asRelative = relative(process.cwd(), dir);
    process.env.PAYPAL_EMULATOR_DATA_DIR = asRelative;
    expect(dataDir()).toBe(dir);
  });
});

describe("the boot with a blank PAYPAL_EMULATOR_DATA_DIR", () => {
  // Where the refusal has to land. `dataDir()` throwing on its first real
  // caller means a SQLite open or a state read inside a render, with the
  // variable's name buried in a stack; instrumentation's `register()` is the
  // one place a developer is still reading output. The control for this case
  // is tests/unit/env-credentials-inert.test.ts, which runs the same
  // `register()` through to the offline seed with a valid data dir.
  const original = process.env.PAYPAL_EMULATOR_DATA_DIR;
  const originalRuntime = process.env.NEXT_RUNTIME;

  afterEach(() => {
    if (original === undefined) delete process.env.PAYPAL_EMULATOR_DATA_DIR;
    else process.env.PAYPAL_EMULATOR_DATA_DIR = original;
    if (originalRuntime === undefined) delete process.env.NEXT_RUNTIME;
    else process.env.NEXT_RUNTIME = originalRuntime;
    vi.restoreAllMocks();
  });

  it("exits 1 and prints the variable's name", async () => {
    // The hook only does work in the Node bundle; the Edge copy compiles to
    // nothing, so without this it would return early and prove nothing.
    process.env.NEXT_RUNTIME = "nodejs";
    process.env.PAYPAL_EMULATOR_DATA_DIR = "   ";
    const exit = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    const { register } = await import("@/instrumentation");
    await register();

    expect(exit).toHaveBeenCalledWith(1);
    expect(errors.join("\n")).toContain(
      "PAYPAL_EMULATOR_DATA_DIR is set to a blank value",
    );
  });
});

describe("the data dir a child process gets", () => {
  // The hole no in-process guard can close: five unit files launch `node`,
  // `git` or the pre-push hook, and a child resolves its own paths in its own
  // process. With PAYPAL_EMULATOR_DATA_DIR simply absent, anything of PayPal Emulator's it ran
  // would resolve the developer's real `.paypal-emulator` and write there with nothing
  // watching. tests/setup.ts therefore leaves the variable set at all times.
  const printDataDir = [
    "-p",
    "process.env.PAYPAL_EMULATOR_DATA_DIR ?? 'unset'",
  ];

  it("is the one this file asked for, inherited", () => {
    const answer = execFileSync("node", printDataDir, {
      encoding: "utf8",
    }).trim();

    expect(answer).toBe(dir);
  });

  it("may be the quarantine, which is what a file with no tempDataDir() gets", () => {
    // The permissive half of `refuseChildDataDir`, whose refusing half is the
    // case below. It has to be asserted from both sides: a guard proven only
    // by what it refuses is one that could refuse everything, and the
    // quarantine is exactly what tests/setup.ts hands a file that never
    // called tempDataDir() while it still launches children.
    //
    // This case used to hand `execFileSync` a PAYPAL_EMULATOR_DATA_DIR and read the
    // same value back, which passed against a setup that never set the
    // variable at all (found in review of #305). What it now asserts is the
    // decision, and the value the guard is protecting is named beside it.
    expect(refuseChildDataDir(QUARANTINE_DATA_DIR)).toBeNull();
    expect(refuseChildDataDir(dir)).toBeNull();
    expect(refuseChildDataDir(REAL_DATA_DIR)).not.toBeNull();
    expect(refuseChildDataDir(undefined)).not.toBeNull();
  });

  it("refuses a hand-built environment that drops it", () => {
    // An inherited environment is safe by construction, so this is the one
    // remaining way to hand a child the real `.paypal-emulator`:
    // tests/support/git-sandbox.ts builds an environment from scratch, and a
    // copy of it that forgot this variable would take the guard off.
    let message = "";
    try {
      execFileSync("node", printDataDir, {
        encoding: "utf8",
        // NODE_ENV because this repo's ProcessEnv requires it, and this is a
        // hand-built environment: it carries what it is given and nothing else.
        env: { PATH: process.env.PATH ?? "", NODE_ENV: process.env.NODE_ENV },
      });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }

    expect(message).toContain("Refusing to launch execFileSync");
    expect(message).toContain("no PAYPAL_EMULATOR_DATA_DIR is set");
    expect(message).toContain("refuses a hand-built environment");
  });

  it("refuses a hand-built environment pointed at the real one", () => {
    expect(() =>
      execFileSync("node", printDataDir, {
        env: { ...process.env, PAYPAL_EMULATOR_DATA_DIR: REAL_DATA_DIR },
      }),
    ).toThrow(/must be a throwaway one/);
  });

  // `util.promisify` does not call the launcher: for `exec` and `execFile` it
  // returns the function on `[util.promisify.custom]`, which launches the
  // child itself. The guard used to forward that read to the unguarded
  // original, so the promisified call ran a hand-built environment the
  // direct call refused (#1138).
  const promisified = {
    exec: (env?: NodeJS.ProcessEnv) =>
      promisify(exec)(`node ${printDataDir.map((a) => `"${a}"`).join(" ")}`, {
        env,
      }),
    execFile: (env?: NodeJS.ProcessEnv) =>
      promisify(execFile)("node", printDataDir, { env }),
  };

  it.each(Object.entries(promisified))(
    "refuses promisify(%s) handed a hand-built environment that drops it",
    (name, run) => {
      expect(() =>
        run({ PATH: process.env.PATH ?? "", NODE_ENV: process.env.NODE_ENV }),
      ).toThrow(`Refusing to launch promisify(${name})`);
    },
  );

  it.each(Object.entries(promisified))(
    "refuses promisify(%s) handed a hand-built environment pointed at the real one",
    (_name, run) => {
      expect(() =>
        run({ ...process.env, PAYPAL_EMULATOR_DATA_DIR: REAL_DATA_DIR }),
      ).toThrow(/must be a throwaway one/);
    },
  );

  it.each(Object.entries(promisified))(
    "still runs promisify(%s) with an inherited environment, and resolves stdout and stderr",
    async (_name, run) => {
      // The guarded launcher must keep Node's own promisified shape: an
      // object with both streams, not the bare stdout a generic promisify of
      // a callback API resolves.
      const { stdout, stderr } = await run(undefined);
      expect(stdout.trim()).toBe(dir);
      expect(stderr).toBe("");
    },
  );
});
