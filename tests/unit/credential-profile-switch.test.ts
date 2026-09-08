/**
 * Switching and deleting a sandbox profile, now that each profile owns a
 * database file (#274 phase 3).
 *
 * The rule asserted here rather than described: deleting a profile KEEPS its
 * database file unless the developer asks for it to go. The rows in it —
 * subscribers above all — arrived by webhook and cannot be re-fetched from
 * PayPal, so the default has to be "keep" and a mis-click has to be
 * survivable. Asserted on the filesystem, sidecars included, because a
 * "profile deleted" toast looks identical either way.
 *
 * lib/tunnel is NOT mocked and no tunnel is up, so the handover wrapper every
 * activation runs through does nothing here. That half — released under the
 * old app, claimed under the new one, and skipped when neither owns the
 * registration — is asserted against a live fake tunnel in
 * profile-tunnel-handover.test.ts, where the PayPal seams are the only fakes
 * and the ordering therefore comes from the code.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  sandboxDbFile,
  SECOND_PROFILE_ID,
  tempDataDir,
  TEST_PROFILE_ID,
} from "../support/temp-data-dir";
import { setStoredProfiles, testProfile } from "../support/credential-profiles";

const dir = tempDataDir("credential-profile-switch", {
  environment: null,
  credentials: true,
  profiles: 2,
  noForwardUrl: true,
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// Every credential action refuses a non-local caller, which needs a request
// context to read a host from.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

// Deferred so the tempDataDir() call above runs first. Belt and braces since
// #285: lib/state-store and lib/db resolve their paths per use.
const { activeProfileIdSync } = await import("@/lib/state-store");
const { removeCredentialProfile, switchCredentialProfile } =
  await import("@/app/actions/credentials");
const { deleteProfileDb, getDbForEnv } = await import("@/lib/db");

beforeEach(async () => {
  await setStoredProfiles([
    testProfile({ id: TEST_PROFILE_ID }),
    testProfile({ id: SECOND_PROFILE_ID, label: "Second sandbox" }),
  ]);
  const { setConfig, ACTIVE_PROFILE_KEY } = await import("@/lib/state-store");
  await setConfig(ACTIVE_PROFILE_KEY, TEST_PROFILE_ID);
});

describe("switchCredentialProfile", () => {
  it("activates the profile it names", async () => {
    const result = await switchCredentialProfile(SECOND_PROFILE_ID);

    expect(result).toEqual({ success: true, profileId: SECOND_PROFILE_ID });
    expect(activeProfileIdSync()).toBe(SECOND_PROFILE_ID);
  });

  it("refuses an id that names nothing, and switches nothing", async () => {
    const result = await switchCredentialProfile("never-added");

    expect(result).toMatchObject({
      success: false,
      error: 'No credential profile named "never-added".',
    });
    // The developer is left authenticating as whoever they already were,
    // rather than as nobody.
    expect(activeProfileIdSync()).toBe(TEST_PROFILE_ID);
  });
});

describe("removeCredentialProfile", () => {
  const secondDb = join(dir, sandboxDbFile(SECOND_PROFILE_ID));

  beforeEach(async () => {
    // Opening the file is what creates it, exactly as a sync would.
    await getDbForEnv({ sandbox: SECOND_PROFILE_ID });
    expect(existsSync(secondDb)).toBe(true);
  });

  it("keeps the profile's data by default", async () => {
    await removeCredentialProfile(SECOND_PROFILE_ID);

    const { readCredentialProfiles } = await import("@/lib/state-store");
    expect(readCredentialProfiles().map((p) => p.id)).toEqual([
      TEST_PROFILE_ID,
    ]);
    // The unrecoverable half survives a Delete click: subscribers only ever
    // arrive by webhook, so the file is kept unless asked for.
    expect(existsSync(secondDb)).toBe(true);
  });

  it("deletes the data file when the developer asks for it", async () => {
    await removeCredentialProfile(SECOND_PROFILE_ID, { deleteData: true });

    const { readCredentialProfiles } = await import("@/lib/state-store");
    expect(readCredentialProfiles().map((p) => p.id)).toEqual([
      TEST_PROFILE_ID,
    ]);
    expect(existsSync(secondDb)).toBe(false);
    // The WAL sidecars go with it — a delete that took only the database
    // would leave a write-ahead log still holding rows.
    expect(existsSync(`${secondDb}-wal`)).toBe(false);
    expect(existsSync(`${secondDb}-shm`)).toBe(false);
  });

  it("re-opens a fresh file for a profile re-added under the same id", async () => {
    await removeCredentialProfile(SECOND_PROFILE_ID, { deleteData: true });
    await setStoredProfiles([
      testProfile({ id: TEST_PROFILE_ID }),
      testProfile({ id: SECOND_PROFILE_ID, label: "Second sandbox" }),
    ]);

    // The cache entry went with the file, so this is a new client on a new
    // inode rather than one still writing to the deleted one.
    const db = await getDbForEnv({ sandbox: SECOND_PROFILE_ID });
    await db.execute(`SELECT 1`);
    expect(existsSync(secondDb)).toBe(true);
  });

  /**
   * The path-traversal regression (#274 phase 3 security review). The id used
   * to go from the request straight to `deleteProfileDb`, and path.join pops
   * the `sandbox.` component: `sandbox.` + `/../offline` + `.db` resolves to
   * `offline.db`. Asking to delete a profile that did not exist therefore
   * destroyed the offline environment's database — its samples, its stored
   * deliveries and its subscribers — and reported success.
   *
   * Two belts, and this exercises both from the outside: only the entry
   * `deleteCredentialProfile` hands BACK reaches the filesystem, and
   * `envDbFile` refuses any id that fails `PROFILE_ID_SHAPE`. Asserted on the
   * files, since the action answers the same way either way.
   */
  it.each([
    "/../offline",
    "../offline",
    "..",
    "/etc/passwd",
    `${SECOND_PROFILE_ID}\u0000`,
    "%2e%2e/offline",
  ])("deletes nothing for the id %j", async (id) => {
    // Every neighbour a traversal could reach, including the offline
    // environment's file — the one the original bug actually destroyed.
    await getDbForEnv("offline");
    expect(existsSync(join(dir, "offline.db"))).toBe(true);
    const before = readdirSync(dir).sort();

    await removeCredentialProfile(id, { deleteData: true });

    // Not one file gone: asserted as the whole directory, because the bug
    // was a path resolving somewhere nobody thought to look.
    expect(readdirSync(dir).sort()).toEqual(before);
    expect(existsSync(secondDb)).toBe(true);
    // And no profile was forgotten either: an id that names nothing is not a
    // delete, whatever it is shaped like.
    const { readCredentialProfiles } = await import("@/lib/state-store");
    expect(readCredentialProfiles().map((p) => p.id)).toEqual([
      TEST_PROFILE_ID,
      SECOND_PROFILE_ID,
    ]);
  });

  it("refuses to even NAME a file for a traversal id, belt two", async () => {
    // The gate above (only a stored entry reaches the filesystem) is what
    // stops this today, so the file namer's own refusal has to be asserted
    // directly or it is untested until the day a fourth caller forgets.
    await getDbForEnv("offline");
    const before = readdirSync(dir).sort();

    await expect(deleteProfileDb("/../offline")).rejects.toThrow(
      /not a valid stored-profile id/,
    );

    expect(readdirSync(dir).sort()).toEqual(before);
  });
});
