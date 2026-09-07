/**
 * The one-shot adoption of a pre-Phase-2 `.env.local` pair
 * (lib/legacy-credential-import.ts).
 *
 * Nothing reads PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET as credentials any
 * more, so a developer upgrading in place would have booted straight into the
 * first-run wizard and been asked to paste credentials the machine already
 * had. This module exists to prevent exactly that, and its two rules are the
 * ones worth pinning: it runs ONCE ever, and it does not ask PayPal anything.
 *
 * "Once ever" is guarded by a state flag rather than by "are there profiles?".
 * That distinction is the whole test below: a developer who deletes the
 * imported profile on purpose must not find it back after the next restart.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandboxDbFile, tempDataDir } from "../support/temp-data-dir";
import { setStoredProfiles, testProfile } from "../support/credential-profiles";

const dir = tempDataDir("legacy-env-import", {
  environment: null,
  credentials: false,
});

// Deferred: lib/state-store resolves its file path at module load.
const { ACTIVE_PROFILE_KEY, CREDENTIAL_PROFILES_KEY, getConfig, setConfig } =
  await import("@/lib/state-store");
const { deleteCredentialProfile, listProfileSummaries, resolveCredentials } =
  await import("@/lib/credential-profiles");
const {
  adoptStrandedSandboxDb,
  dismissLegacyImportNotice,
  importLegacyEnvCredentials,
  LEGACY_IMPORT_PROFILE_LABEL,
  legacyImportNoticePending,
} = await import("@/lib/legacy-credential-import");

const LEGACY_CLIENT_ID = "AeLegacyClientId000000000000000000000000abcd";
const LEGACY_SECRET = "ELegacySecret00000000000000000000000000wxyz";

beforeEach(async () => {
  await setConfig(CREDENTIAL_PROFILES_KEY, "[]");
  await setConfig(ACTIVE_PROFILE_KEY, "");
  await setConfig("legacy_env_import_done", "");
  await setConfig("legacy_env_import_notice", "");
  delete process.env.PAYPAL_CLIENT_ID;
  delete process.env.PAYPAL_CLIENT_SECRET;
  // The import runs on the boot path and reports what it did.
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("a boot with the legacy pair in the environment", () => {
  beforeEach(() => {
    process.env.PAYPAL_CLIENT_ID = LEGACY_CLIENT_ID;
    process.env.PAYPAL_CLIENT_SECRET = LEGACY_SECRET;
  });

  it("adopts the pair as an active profile, unproven", async () => {
    const fetchTrap = vi.fn(async () => {
      throw new Error("the import must not talk to PayPal");
    });
    vi.stubGlobal("fetch", fetchTrap);

    await importLegacyEnvCredentials();

    const summaries = await listProfileSummaries();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      label: LEGACY_IMPORT_PROFILE_LABEL,
      active: true,
      // Unproven, not proven-bad: no token exchange has been run against it,
      // and making one a precondition of booting would strand a developer
      // whose PayPal is unreachable behind a screen that never renders.
      appId: null,
      lastTestedAt: null,
      lastTestOk: false,
    });
    expect(fetchTrap).not.toHaveBeenCalled();

    // It is a real credential from the first request onwards.
    expect((await resolveCredentials())?.clientId).toBe(LEGACY_CLIENT_ID);
    expect((await resolveCredentials())?.secret).toBe(LEGACY_SECRET);

    vi.unstubAllGlobals();
  });

  it("raises a notice Settings can dismiss without undoing the import", async () => {
    await importLegacyEnvCredentials();
    expect(await legacyImportNoticePending()).toBe(true);

    await dismissLegacyImportNotice();

    expect(await legacyImportNoticePending()).toBe(false);
    // Dismissing the reminder is not undoing the import: the profile stays,
    // and the one-shot flag stays down.
    expect(await listProfileSummaries()).toHaveLength(1);
    expect(await getConfig("legacy_env_import_done", "")).toBe("1");
  });

  it("never runs twice, not even after the profile is deleted", async () => {
    await importLegacyEnvCredentials();
    const [imported] = await listProfileSummaries();
    expect(imported).toBeDefined();

    // Second boot with the same .env.local still present.
    await importLegacyEnvCredentials();
    expect(await listProfileSummaries()).toHaveLength(1);

    // The developer deletes it on purpose. A guard keyed on "is the list
    // empty?" would resurrect it here, which is the bug the flag prevents.
    await deleteCredentialProfile(imported?.id ?? "");
    await importLegacyEnvCredentials();
    expect(await listProfileSummaries()).toEqual([]);
    expect(await resolveCredentials()).toBeNull();
  });
});

describe("a boot without the legacy pair", () => {
  it("imports nothing and raises no notice", async () => {
    await importLegacyEnvCredentials();

    expect(await listProfileSummaries()).toEqual([]);
    expect(await legacyImportNoticePending()).toBe(false);
    // The flag stays UP, so a developer who adds the pair later still gets
    // their one import.
    expect(await getConfig("legacy_env_import_done", "")).toBe("");

    process.env.PAYPAL_CLIENT_ID = LEGACY_CLIENT_ID;
    process.env.PAYPAL_CLIENT_SECRET = LEGACY_SECRET;
    await importLegacyEnvCredentials();
    expect(await listProfileSummaries()).toHaveLength(1);
  });

  it("imports nothing when only half the pair is set", async () => {
    process.env.PAYPAL_CLIENT_ID = LEGACY_CLIENT_ID;

    await importLegacyEnvCredentials();

    expect(await listProfileSummaries()).toEqual([]);
    expect(await legacyImportNoticePending()).toBe(false);
  });
});

/**
 * The database that pair had already filled.
 *
 * A pre-per-profile Studio synced one sandbox into one `sandbox.db`. Nothing
 * in this Studio can open a file by that name — every sandbox file is
 * `sandbox.<profileId>.db` — so the import that adopts the credentials also
 * adopts their data. Left behind, the file is invisible to every enumeration
 * in lib/db while still holding subscribers PayPal can never hand back.
 */
describe("the sandbox.db an older Studio synced", () => {
  const legacy = join(dir, "sandbox.db");

  beforeEach(() => {
    process.env.PAYPAL_CLIENT_ID = LEGACY_CLIENT_ID;
    process.env.PAYPAL_CLIENT_SECRET = LEGACY_SECRET;
    for (const name of ["sandbox.db", "sandbox.db-wal", "sandbox.db-shm"]) {
      rmSync(join(dir, name), { force: true });
    }
  });

  it("renames it to the imported profile's file, sidecars included", async () => {
    writeFileSync(legacy, "old sandbox rows");
    // The WAL sidecar holds committed rows of its own, so a rename that took
    // only the main file would leave data behind and pair a log with the
    // wrong database.
    writeFileSync(`${legacy}-wal`, "old sandbox wal");

    await importLegacyEnvCredentials();
    const [imported] = await listProfileSummaries();
    const adopted = join(dir, sandboxDbFile(imported?.id ?? ""));

    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(`${legacy}-wal`)).toBe(false);
    expect(readFileSync(adopted, "utf8")).toBe("old sandbox rows");
    expect(readFileSync(`${adopted}-wal`, "utf8")).toBe("old sandbox wal");

    rmSync(adopted, { force: true });
    rmSync(`${adopted}-wal`, { force: true });
  });

  it("imports the pair normally when there is no sandbox.db to adopt", async () => {
    await importLegacyEnvCredentials();
    const [imported] = await listProfileSummaries();

    expect(imported?.label).toBe(LEGACY_IMPORT_PROFILE_LABEL);
    // No file is invented: the profile's database is created on first use,
    // like any other.
    expect(existsSync(join(dir, sandboxDbFile(imported?.id ?? "")))).toBe(
      false,
    );
  });

  it("adopts it for the NEW profile rather than the deleted one's file", async () => {
    // Import once to create the profile, then give it a file…
    await importLegacyEnvCredentials();
    const [first] = await listProfileSummaries();
    const kept = join(dir, sandboxDbFile(first?.id ?? ""));
    writeFileSync(kept, "the profile's own rows");

    // …then delete the profile, keeping its data, and re-run the one-shot
    // import: the state a developer reaches by removing the imported profile
    // and restarting.
    await setConfig("legacy_env_import_done", "");
    await setConfig(CREDENTIAL_PROFILES_KEY, "[]");
    writeFileSync(legacy, "old sandbox rows");
    await importLegacyEnvCredentials();

    const [second] = await listProfileSummaries();
    // A new id, because the kept file's id counts as taken: handing that file
    // to a re-import would be handing one account's subscribers to another.
    expect(second?.id).not.toBe(first?.id);
    expect(readFileSync(kept, "utf8")).toBe("the profile's own rows");
    // The legacy file goes to the profile that was just created, which is the
    // only profile those credentials can belong to.
    const adopted = join(dir, sandboxDbFile(second?.id ?? ""));
    expect(readFileSync(adopted, "utf8")).toBe("old sandbox rows");
    expect(existsSync(legacy)).toBe(false);

    rmSync(kept, { force: true });
    rmSync(adopted, { force: true });
  });

  it("adopts a stranded one for the sole stored profile", async () => {
    // Stored profiles existed before the per-profile layout, so a machine can
    // hold a profile in state.json, nothing left to import, and a full
    // sandbox.db that nothing adopts, nothing enumerates and no reset sweeps:
    // the profile renders empty over a file full of subscribers, and not one
    // line of log used to mention it.
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await importLegacyEnvCredentials();
    const [only] = await listProfileSummaries();
    expect(only?.id).toBeTruthy();
    // Arriving AFTER the import, so this is the case no import will run for.
    writeFileSync(legacy, "stranded sandbox rows");
    writeFileSync(`${legacy}-wal`, "stranded sandbox wal");

    await adoptStrandedSandboxDb();

    // With exactly one stored profile the owner is not a guess: there is
    // nothing else the file could belong to.
    const adopted = join(dir, sandboxDbFile(only?.id ?? ""));
    expect(readFileSync(adopted, "utf8")).toBe("stranded sandbox rows");
    expect(readFileSync(`${adopted}-wal`, "utf8")).toBe("stranded sandbox wal");
    expect(existsSync(legacy)).toBe(false);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("Adopted the pre-per-profile sandbox.db"),
    );

    log.mockRestore();
    rmSync(adopted, { force: true });
    rmSync(`${adopted}-wal`, { force: true });
  });

  it("leaves a stranded one in place, and names it, when the owner is a guess", async () => {
    // Two stored profiles: Studio cannot know which account synced the file,
    // and overwriting either one's data to recover it is not a trade it may
    // make on its own. Naming a file it will not touch is the honest answer,
    // and it says it on every boot, because a rename by hand is what fixes
    // it.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await setStoredProfiles([
      testProfile({ id: "one", label: "One" }),
      testProfile({ id: "two", label: "Two" }),
    ]);
    writeFileSync(legacy, "old sandbox rows");

    await adoptStrandedSandboxDb();

    expect(readFileSync(legacy, "utf8")).toBe("old sandbox rows");
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("is left over from a Studio that kept one"),
    );
    // The ids are in the sentence, so the developer knows what to rename it
    // to without reading the docs.
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Stored profile ids: one, two."),
    );

    warn.mockRestore();
  });
});
