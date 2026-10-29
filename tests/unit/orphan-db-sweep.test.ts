/**
 * The factory reset's sweep of unreachable database files (#274 phase 3), and
 * the one state it must refuse to act in.
 *
 * "Orphaned" is not something PayPal Emulator may INFER from an empty profile list.
 * `readCredentialProfiles()` is the read-only parser, and it answers "no
 * profiles" for three quite different situations: a hand-broken
 * `credential_profiles` value, a `state.json` that was moved aside as
 * unreadable, and a data dir that has no `state.json` at all (a restored
 * backup, a PAYPAL_EMULATOR_DATA_DIR pointed somewhere new). Deriving orphanhood from
 * that answer made ONE stray character in state.json turn "Reset all data"
 * into "delete every sandbox account's subscribers" — rows that arrive only
 * by webhook, that PayPal has no API to hand back, and that the confirm strip
 * was at that moment promising to leave alone.
 *
 * Everything here is asserted on the files on disk and on the rows each file
 * reads back: a sweep is a filesystem operation, and a return value is not
 * evidence that the bytes are still there.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  sandboxDbFile,
  SECOND_PROFILE_ID,
  tempDataDir,
  TEST_PROFILE_ID,
} from "../support/temp-data-dir";
import {
  clearStoredProfiles,
  setStoredProfiles,
  testProfile,
} from "../support/credential-profiles";
import { withRowKey } from "@/lib/payment-key";
import type { DbEnv } from "@/lib/state-store";

const dir = tempDataDir("orphan-db-sweep", {
  environment: null,
  credentials: true,
  profiles: 2,
  noForwardUrl: true,
});

/** The two seeded profiles' environments, and a third nobody stores. */
const FIRST: DbEnv = { sandbox: TEST_PROFILE_ID };
const SECOND: DbEnv = { sandbox: SECOND_PROFILE_ID };
const DELETED_ID = "deleted-profile";

// Deferred imports, so tempDataDir() above runs first. Belt and braces since
// #285: lib/db and lib/state-store resolve their paths per use.
const openDb = () => import("@/lib/db");
const openStore = () => import("@/lib/state-store");
const openSyncStore = () => import("@/lib/sync-store");

/** The one row each profile's file is identified by. */
function payment(transactionId: string) {
  return withRowKey({
    kind: "transaction",
    transactionId,
    eventCode: "T0006",
    status: "COMPLETED",
    amount: 12,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-03-01T10:00:00Z",
    updatedAt: "2026-03-01T10:00:00Z",
  });
}

/** The transaction ids a profile's own file reads back. */
async function rowsIn(env: DbEnv): Promise<string[]> {
  const { withDbEnv } = await openDb();
  const store = await openSyncStore();
  const rows = await withDbEnv(env, () => store.getSyncedPayments());
  return rows.map((r) => r.id);
}

/** Seed both profiles' files with a row of their own, plus a leftover live.db. */
async function seedFiles(): Promise<void> {
  const { withDbEnv } = await openDb();
  const store = await openSyncStore();
  await withDbEnv(FIRST, () =>
    store.replacePayments([payment("FIRST-1")], "reporting", ["reporting"]),
  );
  await withDbEnv(SECOND, () =>
    store.replacePayments([payment("SECOND-1")], "reporting", ["reporting"]),
  );
  writeFileSync(join(dir, "live.db"), "production rows");
}

beforeEach(async () => {
  const { ACTIVE_PROFILE_KEY, setConfig } = await openStore();
  await setStoredProfiles([
    testProfile({ id: TEST_PROFILE_ID }),
    testProfile({ id: SECOND_PROFILE_ID, label: "Second sandbox" }),
  ]);
  await setConfig(ACTIVE_PROFILE_KEY, TEST_PROFILE_ID);
  await seedFiles();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("a profile list PayPal Emulator cannot parse", () => {
  beforeEach(async () => {
    const { CREDENTIAL_PROFILES_KEY, setConfig } = await openStore();
    // The reviewer's input, character for character: one stray brace is
    // enough, and this is exactly what a half-finished hand edit leaves.
    await setConfig(CREDENTIAL_PROFILES_KEY, "[{ this is not json");
  });

  it("leaves every sandbox database file exactly where it is", async () => {
    const { removeOrphanedEnvDbs } = await openDb();

    const removed = await removeOrphanedEnvDbs();

    // live.db needs no list — no profile can ever claim that name — so the
    // half of the sweep that can still be trusted still runs.
    expect(removed).toEqual(["live.db"]);
    expect(existsSync(join(dir, "live.db"))).toBe(false);

    // The part that matters: both accounts' files, and their rows, survive a
    // reset performed in the degraded state.
    expect(existsSync(join(dir, sandboxDbFile(TEST_PROFILE_ID)))).toBe(true);
    expect(existsSync(join(dir, sandboxDbFile(SECOND_PROFILE_ID)))).toBe(true);
    expect(await rowsIn(FIRST)).toEqual([payment("FIRST-1").id]);
    expect(await rowsIn(SECOND)).toEqual([payment("SECOND-1").id]);
  });

  it("says out loud that it swept nothing, and why", async () => {
    const { removeOrphanedEnvDbs, UNSWEPT_SANDBOX_DBS_MESSAGE } =
      await openDb();

    await removeOrphanedEnvDbs();

    // A reset that deletes nothing reads as "there was nothing to delete"
    // unless it explains itself — and the developer needs to know their
    // state.json is the thing to fix.
    expect(console.warn).toHaveBeenCalledWith(
      UNSWEPT_SANDBOX_DBS_MESSAGE["unreadable-list"],
    );
    expect(UNSWEPT_SANDBOX_DBS_MESSAGE["unreadable-list"]).toContain(
      "state.json",
    );
  });

  it("tells the confirm strip that it cannot name an orphan", async () => {
    const { listOrphanedEnvDbs } = await openDb();

    // What the Settings strip renders from. The reason is what stops it
    // promising the sweep it is not going to perform, and naming which of
    // the two refusals it is decides which sentence it shows.
    expect(listOrphanedEnvDbs()).toEqual({
      files: ["live.db"],
      unswept: "unreadable-list",
    });
  });
});

describe("a profile list with ONE entry PayPal Emulator cannot read", () => {
  beforeEach(async () => {
    const { CREDENTIAL_PROFILES_KEY, setConfig } = await openStore();
    // A mid-rotation hand edit: the second profile's secret was blanked and
    // never filled back in. The value is still valid JSON, still an array,
    // and every other entry is fine — so the list reads "clean" while one
    // profile has silently vanished from it.
    await setConfig(
      CREDENTIAL_PROFILES_KEY,
      JSON.stringify([
        testProfile({ id: TEST_PROFILE_ID }),
        testProfile({ id: SECOND_PROFILE_ID, secret: "" }),
      ]),
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("keeps the dropped profile's database file, rows and all", async () => {
    const { removeOrphanedEnvDbs } = await openDb();

    const removed = await removeOrphanedEnvDbs();

    // The whole point: an entry PayPal Emulator cannot READ is not a profile that
    // does not EXIST. Classifying its file as orphaned deleted an account's
    // subscribers over one blanked field, which is the same fail-open the
    // unparseable-text gate was written for, one level down.
    expect(removed).toEqual(["live.db"]);
    expect(existsSync(join(dir, sandboxDbFile(SECOND_PROFILE_ID)))).toBe(true);
    expect(await rowsIn(SECOND)).toEqual([payment("SECOND-1").id]);
    // And the entry that DID parse keeps its file too, of course.
    expect(existsSync(join(dir, sandboxDbFile(TEST_PROFILE_ID)))).toBe(true);
    expect(await rowsIn(FIRST)).toEqual([payment("FIRST-1").id]);
    // The parse says which entry, because "one of your profiles is missing"
    // is not something the reset message can work out.
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("could not be read"),
    );
  });

  it("refuses the sandbox half and names the entry it could not read", async () => {
    const {
      listOrphanedEnvDbs,
      removeOrphanedEnvDbs,
      UNSWEPT_SANDBOX_DBS_MESSAGE,
    } = await openDb();

    expect(listOrphanedEnvDbs()).toEqual({
      files: ["live.db"],
      unswept: "unreadable-list",
    });

    await removeOrphanedEnvDbs();

    expect(console.warn).toHaveBeenCalledWith(
      UNSWEPT_SANDBOX_DBS_MESSAGE["unreadable-list"],
    );
  });
});

describe("a state.json recreated with no profiles in it", () => {
  beforeEach(async () => {
    // What the wizard's "Start offline instead" leaves behind after the
    // preserve-aside: a NEW state.json that parses cleanly, exists, and lists
    // nothing — while the profiles are sitting in a state.json.corrupt-*
    // nobody has looked at yet. The sandbox files next to it are theirs.
    await clearStoredProfiles();
  });

  it("leaves every sandbox database file exactly where it is", async () => {
    const { removeOrphanedEnvDbs } = await openDb();

    const removed = await removeOrphanedEnvDbs();

    expect(removed).toEqual(["live.db"]);
    expect(existsSync(join(dir, sandboxDbFile(TEST_PROFILE_ID)))).toBe(true);
    expect(existsSync(join(dir, sandboxDbFile(SECOND_PROFILE_ID)))).toBe(true);
    expect(await rowsIn(FIRST)).toEqual([payment("FIRST-1").id]);
    expect(await rowsIn(SECOND)).toEqual([payment("SECOND-1").id]);
  });

  it("says the files are unattributed rather than blaming state.json", async () => {
    const { listOrphanedEnvDbs, removeOrphanedEnvDbs } = await openDb();

    expect(listOrphanedEnvDbs()).toEqual({
      files: ["live.db"],
      unswept: "unattributed-files",
    });

    await removeOrphanedEnvDbs();

    // A different fix from the unreadable case: there is nothing wrong with
    // this state.json, so telling the developer to repair it would send them
    // looking for a fault that is not there.
    const { UNSWEPT_SANDBOX_DBS_MESSAGE } = await openDb();
    expect(console.warn).toHaveBeenCalledWith(
      UNSWEPT_SANDBOX_DBS_MESSAGE["unattributed-files"],
    );
  });

  // The refusal is narrow on purpose: it is about sandbox files whose owner
  // is unknown, so a data dir with zero profiles and NO sandbox files still
  // sweeps `live.db`. That case is asserted end to end by
  // sync-store-writers.test.ts ("deletes a live.db left behind by a PayPal Emulator
  // that still had live mode"), which runs in a dir with neither — asserting
  // it here would mean unlinking the files this file's other tests read back.
});

describe("a data directory with no state.json", () => {
  beforeEach(() => {
    // A restored backup, or PAYPAL_EMULATOR_DATA_DIR moved: the files are here and
    // nothing says whose they are. Missing is the one unreadable state that
    // does NOT get preserved aside, so it reaches the sweep as an empty list.
    rmSync(join(dir, "state.json"), { force: true });
  });

  it("leaves every sandbox database file exactly where it is", async () => {
    const { removeOrphanedEnvDbs } = await openDb();

    const removed = await removeOrphanedEnvDbs();

    expect(removed).toEqual(["live.db"]);
    expect(existsSync(join(dir, sandboxDbFile(TEST_PROFILE_ID)))).toBe(true);
    expect(existsSync(join(dir, sandboxDbFile(SECOND_PROFILE_ID)))).toBe(true);
    expect(await rowsIn(FIRST)).toEqual([payment("FIRST-1").id]);
    expect(await rowsIn(SECOND)).toEqual([payment("SECOND-1").id]);
  });
});

describe("a profile list PayPal Emulator can read", () => {
  it("deletes the file of a deleted profile, sidecars included, and keeps the stored ones", async () => {
    const { removeOrphanedEnvDbs } = await openDb();
    const deleted = join(dir, sandboxDbFile(DELETED_ID));
    // Deleting a profile keeps its file by default, so this is what a data
    // dir accumulates: rows no page reads and no reset emptied.
    writeFileSync(deleted, "rows of a profile the developer forgot");
    writeFileSync(`${deleted}-wal`, "and its write-ahead log");

    const removed = await removeOrphanedEnvDbs();

    expect(removed.sort()).toEqual(["live.db", sandboxDbFile(DELETED_ID)]);
    expect(existsSync(deleted)).toBe(false);
    expect(existsSync(`${deleted}-wal`)).toBe(false);
    expect(existsSync(join(dir, "live.db"))).toBe(false);
    // The gate above is a refusal to guess, not a refusal to sweep: with a
    // readable list the stored profiles keep their files and nothing else
    // does.
    expect(existsSync(join(dir, sandboxDbFile(TEST_PROFILE_ID)))).toBe(true);
    expect(existsSync(join(dir, sandboxDbFile(SECOND_PROFILE_ID)))).toBe(true);
    expect(await rowsIn(FIRST)).toEqual([payment("FIRST-1").id]);
    expect(await rowsIn(SECOND)).toEqual([payment("SECOND-1").id]);
  });

  it("neither lists nor counts a backup, and takes a swept file's backups with it", async () => {
    const { listOrphanedEnvDbs, listSandboxDbFiles, removeOrphanedEnvDbs } =
      await openDb();
    // What "Reset all data" leaves beside each file it copied (#1258). The
    // stored profile's copy is that profile's, not an orphan; the deleted
    // profile's copy goes when its file does.
    const storedCopy = `${sandboxDbFile(TEST_PROFILE_ID)}.20261029T021500.123Z.bak`;
    const deleted = sandboxDbFile(DELETED_ID);
    const deletedCopy = `${deleted}.20261029T021500.123Z.bak`;
    writeFileSync(join(dir, storedCopy), "a stored profile's copy");
    writeFileSync(join(dir, deleted), "rows of a deleted profile");
    writeFileSync(join(dir, deletedCopy), "and its copy");

    expect(listSandboxDbFiles()).not.toContain(storedCopy);
    expect(listSandboxDbFiles()).not.toContain(deletedCopy);
    expect(listOrphanedEnvDbs().files.sort()).toEqual(
      ["live.db", deleted].sort(),
    );

    const removed = await removeOrphanedEnvDbs();

    expect(removed.sort()).toEqual(["live.db", deleted].sort());
    expect(existsSync(join(dir, deletedCopy))).toBe(false);
    expect(existsSync(join(dir, storedCopy))).toBe(true);
  });
});
