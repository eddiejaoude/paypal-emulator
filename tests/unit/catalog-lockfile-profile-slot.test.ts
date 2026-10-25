/**
 * The lockfile's per-profile slots, and the upgrade path into them (#274
 * phase 3).
 *
 * A plan lives inside ONE PayPal app, so `paypal.catalog.lock.json` records
 * each PayPal-assigned id under `sandbox:<profileId>`. A lockfile written
 * before that split has its ids under the flat `sandbox` slot, and whether
 * those can be adopted depends on something outside the file: how many
 * sandbox profiles are stored. Exactly one is not a guess. Zero or several is,
 * and then the ids are kept, left unread, and SAID OUT LOUD — because the
 * developer's plan ids look lost, and the first apply under either profile
 * re-creates every plan in whichever app it authenticates as. PayPal cannot
 * delete plans, so those duplicates are permanent.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync, mkdirSync, writeFileSync } from "node:fs";
import {
  SECOND_PROFILE_ID,
  tempDataDir,
  TEST_PROFILE_ID,
} from "../support/temp-data-dir";
import {
  clearStoredProfiles,
  setStoredProfiles,
  testProfile,
} from "../support/credential-profiles";

// Two seeded profiles, which is the state most cases here run in: the
// unattributable one.
tempDataDir("lockfile-profile-slot", {
  environment: null,
  credentials: true,
  profiles: 2,
  noForwardUrl: true,
});
// Its own directory, so the developer's committed lockfile is never the file
// read. Relative rather than absolute only because it is tidier to clean up:
// since #255 an absolute PAYPAL_EMULATOR_CATALOG_LOCKFILE is honoured as given rather
// than joined onto the cwd, so either form would be read from where it says.
const LOCK_DIR = ".tmp-lockfile-profile-slot";
const LOCK_FILE = `${LOCK_DIR}/paypal.catalog.lock.json`;
process.env.PAYPAL_EMULATOR_CATALOG_LOCKFILE = LOCK_FILE;

// Deferred so tempDataDir and PAYPAL_EMULATOR_CATALOG_LOCKFILE above are set before
// anything reads them. Belt and braces since #285: lib/catalog/lockfile reads
// its env var per call and the state store it asks about resolves the data
// dir per use.
const openLockfile = () => import("@/lib/catalog/lockfile");

/**
 * A pre-per-profile lockfile: ids under the flat `sandbox` slot, unique per
 * case. Unique because the "said once" guard keys on the ids it reported and
 * the module holds that across a file's cases — shared ids would make each
 * case's expectation depend on which ran before it.
 */
let flatRun = 0;
function writeFlatLockfile(): string {
  flatRun++;
  mkdirSync(LOCK_DIR, { recursive: true });
  writeFileSync(
    LOCK_FILE,
    JSON.stringify({
      version: 1,
      plans: {
        "pro-monthly@USD": { sandbox: `P-FLAT-USD-${flatRun}` },
        "pro-monthly@EUR": { sandbox: `P-FLAT-EUR-${flatRun}` },
      },
    }),
    "utf8",
  );
  return `P-FLAT-USD-${flatRun}`;
}

afterAll(() => rmSync(LOCK_DIR, { recursive: true, force: true }));

/** The flat USD id this case's lockfile carries. */
let flatUsd = "";

beforeEach(() => {
  // Before the spy: vi.spyOn hands back the EXISTING spy for a method it has
  // already replaced, so without this each case would read the calls of every
  // case before it.
  vi.clearAllMocks();
  flatUsd = writeFlatLockfile();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("a flat lockfile slot with exactly one stored profile", () => {
  beforeEach(async () => {
    await setStoredProfiles([testProfile({ id: TEST_PROFILE_ID })]);
  });

  it("adopts the ids into that profile's slot, and keeps the flat line", async () => {
    const { readLockfile, getPlanId } = await openLockfile();

    const lock = await readLockfile();

    // One stored profile means the unattributed ids can only be its app's.
    expect(
      getPlanId(lock, `sandbox:${TEST_PROFILE_ID}`, "pro-monthly@USD"),
    ).toBe(flatUsd);
    // The flat line stays: it is the only record of an id PayPal will never
    // hand back, and dropping it to tidy up is worse than leaving it.
    expect(getPlanId(lock, "sandbox", "pro-monthly@USD")).toBe(flatUsd);
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe("a flat lockfile slot PayPal Emulator cannot attribute", () => {
  beforeEach(async () => {
    await setStoredProfiles([
      testProfile({ id: TEST_PROFILE_ID }),
      testProfile({ id: SECOND_PROFILE_ID, label: "Second sandbox" }),
    ]);
  });

  it("names the ids it is leaving unread with two profiles stored", async () => {
    const { readLockfile, getPlanId } = await openLockfile();

    const lock = await readLockfile();

    // Nothing adopted: with two profiles either app could have applied it.
    expect(
      getPlanId(lock, `sandbox:${TEST_PROFILE_ID}`, "pro-monthly@USD"),
    ).toBeUndefined();
    expect(
      getPlanId(lock, `sandbox:${SECOND_PROFILE_ID}`, "pro-monthly@USD"),
    ).toBeUndefined();
    expect(getPlanId(lock, "sandbox", "pro-monthly@USD")).toBe(flatUsd);

    // Said, not silent: this is the sentence that turns "my plan ids
    // vanished" into "move this line under my profile's slot".
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining(`pro-monthly@USD = ${flatUsd}`),
    );
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("2 sandbox profiles are stored"),
    );
  });

  it("says it once, not once per resolve", async () => {
    const { readLockfile } = await openLockfile();

    await readLockfile();
    await readLockfile();
    await readLockfile();

    // readLockfile also runs on the runtime resolve path (lib/catalog/
    // resolve.ts), which a checkout flow hits per request: a sentence printed
    // there every time is one nobody reads.
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("names the zero-profile case as its own state", async () => {
    await clearStoredProfiles();
    const { readLockfile } = await openLockfile();

    await readLockfile();

    // Zero profiles is not "one profile PayPal Emulator can attribute to": the ids
    // belong to an app that is no longer stored, so they stay put.
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("no sandbox profile is stored"),
    );
  });

  it("stays quiet for a lockfile with no flat ids at all", async () => {
    writeFileSync(
      LOCK_FILE,
      JSON.stringify({
        version: 1,
        plans: {
          "pro-monthly@USD": { [`sandbox:${TEST_PROFILE_ID}`]: "P-OWNED" },
        },
      }),
      "utf8",
    );
    const { readLockfile } = await openLockfile();

    await readLockfile();

    // Nothing to adopt and nothing lost, so there is nothing to report: a
    // warning on every read of a healthy lockfile is a warning people mute.
    expect(console.warn).not.toHaveBeenCalled();
  });
});
