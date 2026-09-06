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
import { tempDataDir } from "../support/temp-data-dir";

tempDataDir("legacy-env-import", { environment: null, credentials: false });

// Deferred: lib/state-store resolves its file path at module load.
const { ACTIVE_PROFILE_KEY, CREDENTIAL_PROFILES_KEY, getConfig, setConfig } =
  await import("@/lib/state-store");
const { deleteCredentialProfile, listProfileSummaries, resolveCredentials } =
  await import("@/lib/credential-profiles");
const {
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
