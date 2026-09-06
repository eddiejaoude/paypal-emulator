/**
 * Switching and deleting a sandbox profile, now that each profile owns a
 * database file and a PayPal app (#274 phase 3).
 *
 * Two rules are asserted here rather than described, because both are
 * ordering rules whose breakage is silent:
 *
 *   • The tunnel's webhook registration is released while the OLD profile is
 *     still active and re-registered once the NEW one is, because only the
 *     owning app's token can delete its endpoint. Get the order wrong and
 *     PayPal keeps delivering to an endpoint registered under credentials
 *     Studio has moved on from — deliveries that are then filed against the
 *     profile the developer just left (app/api/webhooks/paypal/route.ts).
 *   • Deleting a profile keeps its database file unless the developer asks
 *     for it to go. The rows in it arrived by webhook and cannot be
 *     re-fetched, so the default has to be "keep" and a mis-click has to be
 *     survivable.
 *
 * lib/tunnel is mocked so the ORDER is observable (each half records which
 * profile was active when it ran); the real release/claim pair is exercised
 * against a live fake tunnel in tunnel-reconnect.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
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

const hoisted = vi.hoisted(() => ({
  /** The tunnel URL `releaseTunnelWebhook` reports, or null for "no tunnel". */
  tunnelUrl: null as string | null,
  /** Which profile was active as each half ran, in call order. */
  calls: [] as { half: "release" | "claim"; activeProfileId: string | null }[],
}));

vi.mock("@/lib/tunnel", () => ({
  releaseTunnelWebhook: async () => {
    const { activeProfileIdSync } = await import("@/lib/state-store");
    hoisted.calls.push({
      half: "release",
      activeProfileId: activeProfileIdSync(),
    });
    return hoisted.tunnelUrl;
  },
  claimTunnelWebhook: async () => {
    const { activeProfileIdSync } = await import("@/lib/state-store");
    hoisted.calls.push({
      half: "claim",
      activeProfileId: activeProfileIdSync(),
    });
  },
}));

// Deferred: lib/state-store and lib/db resolve their paths at module load.
const { activeProfileIdSync } = await import("@/lib/state-store");
const { removeCredentialProfile, switchCredentialProfile } =
  await import("@/app/actions/credentials");
const { getDbForEnv } = await import("@/lib/db");

beforeEach(async () => {
  hoisted.calls.length = 0;
  hoisted.tunnelUrl = null;
  await setStoredProfiles([
    testProfile({ id: TEST_PROFILE_ID }),
    testProfile({ id: SECOND_PROFILE_ID, label: "Second sandbox" }),
  ]);
  const { setConfig, ACTIVE_PROFILE_KEY } = await import("@/lib/state-store");
  await setConfig(ACTIVE_PROFILE_KEY, TEST_PROFILE_ID);
});

describe("switchCredentialProfile", () => {
  it("moves the tunnel registration across the switch, in that order", async () => {
    hoisted.tunnelUrl = "https://one.trycloudflare.com";

    const result = await switchCredentialProfile(SECOND_PROFILE_ID);

    expect(result).toEqual({ success: true, profileId: SECOND_PROFILE_ID });
    expect(activeProfileIdSync()).toBe(SECOND_PROFILE_ID);
    // The teardown ran as the OLD app (the only token that can delete its
    // endpoint) and the registration as the NEW one.
    expect(hoisted.calls).toEqual([
      { half: "release", activeProfileId: TEST_PROFILE_ID },
      { half: "claim", activeProfileId: SECOND_PROFILE_ID },
    ]);
  });

  it("registers nothing when no tunnel is up", async () => {
    await switchCredentialProfile(SECOND_PROFILE_ID);

    expect(hoisted.calls.map((c) => c.half)).toEqual(["release"]);
  });

  it("puts the registration back when the id names nothing", async () => {
    hoisted.tunnelUrl = "https://one.trycloudflare.com";

    const result = await switchCredentialProfile("never-added");

    expect(result).toMatchObject({ success: false });
    // Nothing switched, so the tunnel is left registered where it was rather
    // than silently deaf.
    expect(activeProfileIdSync()).toBe(TEST_PROFILE_ID);
    expect(hoisted.calls).toEqual([
      { half: "release", activeProfileId: TEST_PROFILE_ID },
      { half: "claim", activeProfileId: TEST_PROFILE_ID },
    ]);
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
});
