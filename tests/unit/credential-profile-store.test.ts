/**
 * The persisted credential-profile model (#274 phase 2) — what `state.json`
 * holds, and what PayPal Emulator makes of it.
 *
 * Profiles are the ONLY credentials now: `.env.local` stopped being a
 * credential source, so every question that used to have an environment
 * variable as its answer has a stored profile as its answer instead, and
 * "there is no profile" has to be a first-class state rather than the
 * fall-through it used to be. The cases below are the ones a running server
 * cannot stage — malformed state, a profile written by an older PayPal Emulator, an
 * active id naming something that was deleted.
 *
 * The real store against a throwaway data dir, deliberately: a mocked one
 * would prove nothing about the file the developer's credentials live in.
 * Which profile a PayPal call ends up authenticating with is
 * tests/unit/online-tooling.test.ts.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";

tempDataDir("credential-profile-store", {
  environment: null,
  credentials: false,
});

// Deferred, as every store test here is, so the tempDataDir() call above runs
// before lib/state-store first reads the data dir. Belt and braces since
// #285: it resolves that path per use, so a static import would work too.
const {
  ACTIVE_PROFILE_KEY,
  activeProfileIdSync,
  CREDENTIAL_PROFILES_KEY,
  envForDataSource,
  getConfig,
  hasStoredCredentials,
  setConfig,
  storedProfileCount,
} = await import("@/lib/state-store");
const {
  addCredentialProfile,
  deleteCredentialProfile,
  listProfileSummaries,
  recordCredentialTest,
  resolveCredentials,
  revealCredentials,
} = await import("@/lib/credential-profiles");
const { pinnedOfflineByEnv } = await import("@/lib/env-flags");

beforeEach(async () => {
  await setConfig(CREDENTIAL_PROFILES_KEY, "[]");
  await setConfig(ACTIVE_PROFILE_KEY, "");
});

describe("no profiles", () => {
  it("resolves to null and forces offline", async () => {
    expect(await resolveCredentials()).toBeNull();
    expect(hasStoredCredentials()).toBe(false);
    expect(storedProfileCount()).toBe(0);
    expect(activeProfileIdSync()).toBeNull();
    expect(envForDataSource(null)).toBe("offline");
    expect(envForDataSource("real")).toBe("offline");
    expect(await listProfileSummaries()).toEqual([]);
  });

  it("treats malformed state as no profiles", async () => {
    await setConfig(CREDENTIAL_PROFILES_KEY, "{not json");
    expect(storedProfileCount()).toBe(0);
    await setConfig(CREDENTIAL_PROFILES_KEY, '{"a":1}');
    expect(storedProfileCount()).toBe(0);
    // A partial entry cannot authenticate, so it is not a profile.
    await setConfig(
      CREDENTIAL_PROFILES_KEY,
      '[{"id":"x","label":"X","clientId":"abc"}]',
    );
    expect(storedProfileCount()).toBe(0);
    expect(await resolveCredentials()).toBeNull();
  });
});

describe("adding", () => {
  it("persists the new fields and becomes resolvable", async () => {
    const added = await addCredentialProfile({
      label: "Marketplace",
      clientId: "AeXampleClientId0000000000000000000000007890",
      secret: "EPrivateSecret000000000000000000000000001234",
      notes: "  the one with subscriptions  ",
      accountEmail: "",
    });
    expect(added).toEqual({ id: "marketplace" });

    // The verification fields are NOT part of the insert: `addCredentialProfile`
    // always creates a profile unverified, and `recordCredentialTest` is the
    // one writer of those three. They used to be passed in here, which made
    // the insert a second writer — and that is how the badge came to mean
    // "when the profile was saved" instead of "when it last worked".
    await recordCredentialTest("marketplace", {
      ok: true,
      appId: "APP-80W284485P519543T",
      testedAt: "2026-09-06T00:00:00.000Z",
    });

    const resolved = await resolveCredentials();
    expect(resolved?.profileId).toBe("marketplace");
    expect(resolved?.clientId).toBe(
      "AeXampleClientId0000000000000000000000007890",
    );
    // The env names the profile, because each one has its own database file.
    expect(envForDataSource("real")).toEqual({ sandbox: "marketplace" });

    const [summary] = await listProfileSummaries();
    expect(summary).toMatchObject({
      id: "marketplace",
      label: "Marketplace",
      active: true,
      appId: "APP-80W284485P519543T",
      lastTestOk: true,
      lastTestedAt: "2026-09-06T00:00:00.000Z",
      notes: "the one with subscriptions",
      accountEmail: null,
      maskedClientId: "AeXamp••••••••7890",
    });
    // `isEnv` marked the synthetic `.env.local` profile. There is no such
    // profile any more, so the flag must not come back as a vestige.
    expect(Object.keys(summary ?? {})).not.toContain("isEnv");
  });

  it("caps the label and de-duplicates ids", async () => {
    const long = "x".repeat(60);
    const first = await addCredentialProfile({
      label: long,
      clientId: "a".repeat(40),
      secret: "b".repeat(40),
    });
    const second = await addCredentialProfile({
      label: long,
      clientId: "c".repeat(40),
      secret: "d".repeat(40),
    });
    expect(first).toEqual({ id: "x".repeat(24) });
    expect(second).toEqual({ id: `${"x".repeat(24)}-2` });
    const [summary] = await listProfileSummaries();
    expect(summary?.label).toHaveLength(40);
  });

  it("refuses a nameless or half-empty submission", async () => {
    expect(
      await addCredentialProfile({ label: "  ", clientId: "a", secret: "b" }),
    ).toEqual({ error: "Give the profile a name." });
    expect(
      await addCredentialProfile({ label: "Ok", clientId: "a", secret: " " }),
    ).toEqual({ error: "Both a client ID and a secret are required." });
    expect(storedProfileCount()).toBe(0);
  });
});

describe("profiles written before Phase 2", () => {
  it("normalises the missing fields instead of leaving them undefined", async () => {
    await setConfig(
      CREDENTIAL_PROFILES_KEY,
      JSON.stringify([
        {
          id: "legacy",
          label: "Legacy",
          clientId: "AeXampleClientId0000000000000000000000007890",
          secret: "secret",
          createdAt: "2025-01-01T00:00:00.000Z",
        },
      ]),
    );
    const [summary] = await listProfileSummaries();
    expect(summary).toStrictEqual({
      id: "legacy",
      label: "Legacy",
      maskedClientId: "AeXamp••••••••7890",
      active: true,
      createdAt: "2025-01-01T00:00:00.000Z",
      appId: null,
      lastTestedAt: null,
      lastTestOk: false,
      notes: null,
      accountEmail: null,
    });
  });
});

describe("a dangling active id", () => {
  it("falls back to the first stored profile, never to nothing", async () => {
    await addCredentialProfile({
      label: "One",
      clientId: "a".repeat(40),
      secret: "b".repeat(40),
    });
    await addCredentialProfile({
      label: "Two",
      clientId: "c".repeat(40),
      secret: "d".repeat(40),
    });
    await setConfig(ACTIVE_PROFILE_KEY, "deleted-long-ago");
    expect(activeProfileIdSync()).toBe("one");
    expect((await resolveCredentials())?.profileId).toBe("one");

    await setConfig(ACTIVE_PROFILE_KEY, "two");
    await deleteCredentialProfile("two");
    expect(activeProfileIdSync()).toBe("one");
    await deleteCredentialProfile("one");
    expect(activeProfileIdSync()).toBeNull();
    expect(await resolveCredentials()).toBeNull();
  });
});

describe("deleting the active profile", () => {
  it("clears the stored selection rather than leaving it dangling", async () => {
    await addCredentialProfile({
      label: "One",
      clientId: "a".repeat(40),
      secret: "b".repeat(40),
    });
    await addCredentialProfile({
      label: "Two",
      clientId: "c".repeat(40),
      secret: "d".repeat(40),
    });
    await setConfig(ACTIVE_PROFILE_KEY, "two");

    await deleteCredentialProfile("two");

    // The stored KEY, not `activeProfileIdSync()`: that reads "one" either
    // way, because a selection naming nothing falls back to the first stored
    // profile. Which is how the clear came to be dead code and pass its own
    // test — "was it active?" was asked AFTER the shortened list had been
    // written, and `activeProfileIdSync` only ever returns an id that is
    // still in the list, so the answer could never be yes and `state.json`
    // kept pointing at a profile that no longer existed.
    expect(await getConfig(ACTIVE_PROFILE_KEY, "unwritten")).toBe("");
    expect(activeProfileIdSync()).toBe("one");
  });
});

describe("PAYPAL_EMULATOR_OFFLINE", () => {
  it("pins offline even with a stored profile", async () => {
    await addCredentialProfile({
      label: "One",
      clientId: "a".repeat(40),
      secret: "b".repeat(40),
    });
    expect(envForDataSource("real")).toEqual({ sandbox: "one" });
    process.env.PAYPAL_EMULATOR_OFFLINE = "1";
    expect(pinnedOfflineByEnv()).toBe(true);
    expect(envForDataSource("real")).toBe("offline");
    // Exactly "1", not any truthy string: an unset-looking value must not pin
    // a developer offline by accident.
    process.env.PAYPAL_EMULATOR_OFFLINE = "false";
    expect(pinnedOfflineByEnv()).toBe(false);
    expect(envForDataSource("real")).toEqual({ sandbox: "one" });
    delete process.env.PAYPAL_EMULATOR_OFFLINE;
  });
});

describe("envForDataSource", () => {
  it("maps mock to offline and real or unset to the active profile, with no live answer", async () => {
    await addCredentialProfile({
      label: "One",
      clientId: "a".repeat(40),
      secret: "b".repeat(40),
    });
    expect(envForDataSource("mock")).toBe("offline");
    expect(envForDataSource("real")).toEqual({ sandbox: "one" });
    // A profile, never chose mock.
    expect(envForDataSource(null)).toEqual({ sandbox: "one" });

    // A live-declaring process: `assertNoLiveIntent` refuses that boot, but a
    // caller importing the mapping directly never passes through it, so the
    // mapping itself has to have no live answer to give. This is the
    // assertion that says no code path can open a live.db (#274).
    process.env.PAYPAL_ENVIRONMENT = "live";
    try {
      expect(envForDataSource("real")).toEqual({ sandbox: "one" });
      expect(envForDataSource("mock")).toBe("offline");
      expect(envForDataSource(null)).toEqual({ sandbox: "one" });
    } finally {
      delete process.env.PAYPAL_ENVIRONMENT;
    }
  });

  it("answers offline whatever the data source says when no profile is stored", () => {
    expect(envForDataSource("real")).toBe("offline");
    expect(envForDataSource(null)).toBe("offline");
  });
});

describe("the summary handed to the client", () => {
  it("carries no secret, in any field", async () => {
    const secret = "EPrivateSecret000000000000000000000000001234";
    await addCredentialProfile({
      label: "Marketplace",
      clientId: "AeXampleClientId0000000000000000000000007890",
      secret,
      notes: "subs app",
    });

    const summaries = await listProfileSummaries();

    // The list is rendered in a Client Component, so this object crosses the
    // network. A `secret` key added "just for the test page" would ship the
    // credential to the browser.
    for (const summary of summaries) {
      expect(Object.keys(summary)).not.toContain("secret");
      expect(Object.keys(summary)).not.toContain("clientSecret");
    }
    const json = JSON.stringify(summaries);
    expect(json).not.toContain(secret);
    // The full client id does not travel either — only the mask does.
    expect(json).not.toContain("AeXampleClientId0000000000000000000000007890");
    expect(json).toContain("AeXamp••••••••7890");
  });
});

describe("revealing one profile's pair", () => {
  it("hands back exactly what was stored, for that profile only", async () => {
    const first = await addCredentialProfile({
      label: "One",
      clientId: "AeOneClientId00000000000000000000000000001111",
      secret: "EOneSecret00000000000000000000000000001111",
    });
    await addCredentialProfile({
      label: "Two",
      clientId: "AeTwoClientId00000000000000000000000000002222",
      secret: "ETwoSecret00000000000000000000000000002222",
    });
    if ("error" in first) throw new Error(first.error);

    expect(await revealCredentials(first.id)).toEqual({
      clientId: "AeOneClientId00000000000000000000000000001111",
      secret: "EOneSecret00000000000000000000000000001111",
    });
  });

  it("answers null for an id nothing stores, rather than an empty pair", async () => {
    // The UI copies what this returns, so a `{ clientId: "", secret: "" }`
    // for a profile deleted in another tab would put two empty strings on the
    // clipboard and call it a credential.
    expect(await revealCredentials("never-stored")).toBeNull();

    const added = await addCredentialProfile({
      label: "Gone",
      clientId: "AeGoneClientId0000000000000000000000000003333",
      secret: "EGoneSecret0000000000000000000000000003333",
    });
    if ("error" in added) throw new Error(added.error);
    await deleteCredentialProfile(added.id);
    expect(await revealCredentials(added.id)).toBeNull();
  });
});
