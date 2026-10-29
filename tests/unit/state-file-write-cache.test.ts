/**
 * Issue #955. `readState` skips the parse when `state.json`'s mtime matches
 * the one it cached, and `writeState` primes that cache with the state it
 * just wrote. It used to key that entry on a `statSync(file)` taken AFTER
 * renaming its tmp into place, which is a second look at a shared path: a
 * second PayPal Emulator on the same data dir (two `next dev` on one
 * checkout, the case the unique tmp name in `writeSecretFileAtomic` exists
 * for) could rename its own file over `state.json` in between. This process
 * then filed its own state under the other writer's mtime, served it on
 * every read, and wrote it back over the other writer on its next
 * `setConfig`.
 *
 * The key is now the mtime of the bytes this process wrote, read with
 * `statSync(tmp)` after the tmp's handle is closed and before the rename.
 * These tests pin both halves of that: the key still matches our own file
 * (or every read after a write would re-parse), and a foreign file landing
 * in the window is never mistaken for ours.
 */
import fs, { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";

// A throwaway data dir: the real one holds sandbox credentials. Before the
// store's first read of the data dir, hence the deferred imports below.
const dir = tempDataDir("state-write-cache", {
  environment: "offline",
  credentials: false,
});
const STATE_FILE = join(dir, "state.json");

afterEach(() => {
  vi.restoreAllMocks();
  // Rebind the store's `node:fs` named imports to the real functions.
  syncBuiltinESMExports();
});

describe("writeState's read cache", () => {
  it("serves the next read from the cache after this process's own write", async () => {
    const { getConfig, setConfig } = await import("@/lib/state-store");
    await setConfig("sync_days", "14");

    // Counted after the write, so the only reads that could land here are
    // the cache misses this test is about.
    const reads = vi.spyOn(fs, "readFileSync");
    syncBuiltinESMExports();

    expect(await getConfig("sync_days", "7")).toBe("14");
    expect(await getConfig("sync_days", "7")).toBe("14");
    // The mtime `statSync(tmp)` reports once the handle is closed is the one
    // stat reports for the renamed file, so the write primed a key that
    // actually hits.
    expect(reads.mock.calls.filter(([path]) => path === STATE_FILE)).toEqual(
      [],
    );
  });

  it("boundary: a concurrent writer renaming over state.json right after our rename is visible to the next read", async () => {
    const { getConfig, setConfig } = await import("@/lib/state-store");
    await setConfig("sync_days", "14");

    // What the other PayPal Emulator writes: our state plus its own change.
    // Its mtime is pinned to a moment our write cannot share, so the test
    // does not depend on the filesystem's timestamp granularity.
    const theirs = `${STATE_FILE}.other-writer`;
    writeFileSync(
      theirs,
      `${JSON.stringify(
        {
          dataSource: null,
          config: { sync_days: "30", other_writer: "theirs" },
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
    const theirMtime = new Date("2020-01-01T00:00:00Z");
    utimesSync(theirs, theirMtime, theirMtime);

    // Our tmp lands on state.json, then theirs lands on top of it before
    // writeState returns: the window between the old rename and its stat.
    const realRenameSync = fs.renameSync;
    let interleaved = false;
    vi.spyOn(fs, "renameSync").mockImplementation((oldPath, newPath) => {
      realRenameSync(oldPath, newPath);
      if (
        !interleaved &&
        newPath === STATE_FILE &&
        String(oldPath).endsWith(".tmp")
      ) {
        interleaved = true;
        realRenameSync(theirs, STATE_FILE);
      }
    });
    syncBuiltinESMExports();
    await setConfig("sync_days", "21");
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    expect(interleaved).toBe(true);

    // Their bytes are what is on disk, so they are what this process reads.
    // Keyed on the path's post-rename stat, the cache filed our "21" under
    // their mtime and answered every one of these from memory.
    expect(await getConfig("sync_days", "7")).toBe("30");
    expect(await getConfig("other_writer", "missing")).toBe("theirs");

    // And our next write starts from their state rather than writing a stale
    // copy back over it.
    await setConfig("sync_days", "60");
    const onDisk = JSON.parse(readFileSync(STATE_FILE, "utf8")) as {
      config: Record<string, string>;
    };
    expect(onDisk.config).toEqual({ sync_days: "60", other_writer: "theirs" });
  });
});
