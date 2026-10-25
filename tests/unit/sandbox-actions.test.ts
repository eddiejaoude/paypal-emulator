import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SECOND_PROFILE_ID,
  TEST_PROFILE_ID,
  tempDataDir,
} from "../support/temp-data-dir";
import { setStoredProfiles, testProfile } from "../support/credential-profiles";

tempDataDir("sandbox-actions", {
  environment: "sandbox",
  credentials: true,
  profiles: 2,
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

const {
  checkAllSandboxProfiles,
  checkSandboxProfile,
  syncAllSandboxProfiles,
  syncSandboxProfile,
} = await import("@/app/actions/sync");
const { ALL_SANDBOX_CONCURRENCY } = await import("@/lib/sandbox-comparison");
const { clearPayPalToken } = await import("@/lib/paypal-api");
const { withDbEnv } = await import("@/lib/db");
const { activeProfileIdSync, setConfig, ACTIVE_PROFILE_KEY } =
  await import("@/lib/state-store");
const { getSyncRuns, getSyncedPlans } = await import("@/lib/sync-store");

const THIRD_PROFILE_ID = "test-three";

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stubPayPal(
  options: { failSecond?: boolean; hold?: boolean; plans?: unknown[] } = {},
): {
  release: () => void;
  active: () => number;
  maxActive: () => number;
  authorizations: string[];
} {
  let release: () => void = () => undefined;
  let barrier: Promise<void> = Promise.resolve();
  if (options.hold) {
    barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
  }
  let active = 0;
  let peak = 0;
  const authorizations: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/v1/oauth2/token")) {
        active += 1;
        peak = Math.max(peak, active);
        await barrier;
        active -= 1;
        const auth = new Headers(init?.headers).get("Authorization") ?? "";
        authorizations.push(auth);
        const second = auth.includes(
          Buffer.from("test-client-id-two").toString("base64"),
        );
        if (options.failSecond && second)
          return response({ error: "invalid_client" }, 401);
        return response({
          access_token: second ? "token-two" : "token-one",
          expires_in: 3600,
        });
      }
      if (url.includes("/v1/reporting/transactions")) {
        return response({ transaction_details: [], total_pages: 1 });
      }
      if (url.includes("/v1/reporting/balances")) {
        return response({
          balances: [],
          last_refresh_time: "2026-10-05T10:00:00Z",
        });
      }
      if (url.includes("/v1/billing/plans")) {
        return response({ plans: options.plans ?? [], total_pages: 1 });
      }
      if (url.includes("/v1/notifications/webhooks-events")) {
        return response({ events: [] });
      }
      if (url.includes("/v1/notifications/webhooks")) {
        return response({ webhooks: [] });
      }
      throw new Error(`Unexpected request ${url}`);
    }),
  );
  return {
    release,
    active: () => active,
    maxActive: () => peak,
    authorizations,
  };
}

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearPayPalToken();
  await setStoredProfiles([
    testProfile(),
    testProfile({ id: SECOND_PROFILE_ID, clientId: "test-client-id-two" }),
  ]);
  await setConfig(ACTIVE_PROFILE_KEY, TEST_PROFILE_ID);
});
describe("all-sandbox actions", () => {
  it("pins credentials and local data while the active profile switches mid-run", async () => {
    // Three profiles, so the active one is never the profile being synced:
    // TEST is active when the sync starts and THIRD once the token exchange
    // has run. Credentials read from the active profile would send TEST's
    // client id, and data written to the active file at either moment would
    // land in TEST's or THIRD's database instead of SECOND's.
    await setStoredProfiles([
      testProfile(),
      testProfile({ id: SECOND_PROFILE_ID, clientId: "test-client-id-two" }),
      testProfile({ id: THIRD_PROFILE_ID, clientId: "test-client-id-three" }),
    ]);
    let basicAuthorization = "";
    stubPayPal({
      plans: [
        {
          id: "P-SECOND",
          name: "Second sandbox plan",
          status: "ACTIVE",
          create_time: "2026-10-01T00:00:00Z",
        },
      ],
    });
    vi.mocked(fetch).mockImplementationOnce(async (_input, init) => {
      basicAuthorization =
        new Headers(init?.headers).get("Authorization") ?? "";
      await setConfig(ACTIVE_PROFILE_KEY, THIRD_PROFILE_ID);
      return response({ access_token: "token-two", expires_in: 3600 });
    });
    expect(activeProfileIdSync()).toBe(TEST_PROFILE_ID);
    const outcome = await syncSandboxProfile(SECOND_PROFILE_ID, "plans");
    expect(activeProfileIdSync()).toBe(THIRD_PROFILE_ID);
    expect(basicAuthorization).toBe(
      `Basic ${Buffer.from("test-client-id-two:test-secret").toString("base64")}`,
    );
    expect(outcome.success).toBe(true);
    const local = (profileId: string) =>
      withDbEnv({ sandbox: profileId }, async () => ({
        runs: (await getSyncRuns(10)).length,
        plans: (await getSyncedPlans()).map((plan) => plan.id),
      }));
    expect(await local(SECOND_PROFILE_ID)).toEqual({
      runs: 1,
      plans: ["P-SECOND"],
    });
    expect(await local(TEST_PROFILE_ID)).toEqual({ runs: 0, plans: [] });
    expect(await local(THIRD_PROFILE_ID)).toEqual({ runs: 0, plans: [] });
  });

  it("checks three profiles with at most the named concurrency bound", async () => {
    await setStoredProfiles([
      testProfile(),
      testProfile({ id: SECOND_PROFILE_ID, clientId: "test-client-id-two" }),
      testProfile({ id: THIRD_PROFILE_ID, clientId: "test-client-id-three" }),
    ]);
    const held = stubPayPal({ hold: true });
    const pending = checkAllSandboxProfiles();
    // The barrier holds every token exchange until the first batch is in
    // flight; a pool that started a third profile early would be holding
    // three by the time this sees the bound.
    await vi.waitFor(() => expect(held.active()).toBe(ALL_SANDBOX_CONCURRENCY));
    held.release();
    const result = await pending;
    expect(result.outcomes).toHaveLength(3);
    expect(held.maxActive()).toBe(ALL_SANDBOX_CONCURRENCY);
  });

  it("preserves one successful check when another profile fails", async () => {
    stubPayPal({ failSecond: true });
    const result = await checkAllSandboxProfiles();
    expect(result.outcomes.map((outcome) => outcome.success)).toEqual([
      true,
      false,
    ]);
    expect(result.outcomes[1]?.error).not.toContain("test-secret");
  });

  it("sync all continues with the next batch after one profile fails", async () => {
    // The failing profile is first and enough profiles follow it that at
    // least one runs in a batch started after the failure.
    const after = [
      TEST_PROFILE_ID,
      ...Array.from(
        { length: ALL_SANDBOX_CONCURRENCY - 1 },
        (_, index) => `test-after-${index}`,
      ),
    ];
    await setStoredProfiles([
      testProfile({ id: SECOND_PROFILE_ID, clientId: "test-client-id-two" }),
      ...after.map((id) => testProfile({ id })),
    ]);
    stubPayPal({ failSecond: true });
    const result = await syncAllSandboxProfiles();
    expect(
      result.outcomes.map((outcome) => [outcome.profileId, outcome.success]),
    ).toEqual([[SECOND_PROFILE_ID, false], ...after.map((id) => [id, true])]);
  });

  it("checks and syncs a stored profile whose id is offline in its own file", async () => {
    // A profile labeled "Offline" is minted the id `offline`. Its data lives
    // in sandbox.offline.db, never in the emulator's offline.db.
    await setStoredProfiles([
      testProfile(),
      testProfile({ id: "offline", clientId: "test-client-id-offline" }),
    ]);
    const paypal = stubPayPal({
      plans: [
        {
          id: "P-OFFLINE-PROFILE",
          name: "Offline profile plan",
          status: "ACTIVE",
          create_time: "2026-10-01T00:00:00Z",
        },
      ],
    });
    expect(await checkSandboxProfile("offline")).toMatchObject({
      success: true,
      profileId: "offline",
    });
    clearPayPalToken();
    expect(await syncSandboxProfile("offline", "plans")).toMatchObject({
      success: true,
      profileId: "offline",
    });
    const ownCredentials = `Basic ${Buffer.from("test-client-id-offline:test-secret").toString("base64")}`;
    expect(paypal.authorizations).toEqual([ownCredentials, ownCredentials]);
    const local = async () => ({
      runs: (await getSyncRuns(10)).length,
      plans: (await getSyncedPlans()).map((plan) => plan.id),
    });
    expect(await withDbEnv({ sandbox: "offline" }, local)).toEqual({
      runs: 1,
      plans: ["P-OFFLINE-PROFILE"],
    });
    expect(await withDbEnv("offline", local)).toEqual({ runs: 0, plans: [] });
  });

  it("refuses an id that names no stored profile, including the emulator's, before any PayPal call", async () => {
    vi.unstubAllGlobals();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockClear();
    for (const id of ["missing", "offline"]) {
      expect(await checkSandboxProfile(id)).toMatchObject({
        success: false,
        error: "Choose a stored sandbox profile to check.",
      });
      expect(await syncSandboxProfile(id)).toMatchObject({
        success: false,
        error:
          "Choose a stored sandbox profile and supported data type to sync.",
      });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses named-profile work while PAYPAL_EMULATOR_OFFLINE pins the emulator", async () => {
    process.env.PAYPAL_EMULATOR_OFFLINE = "1";
    try {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      expect((await checkSandboxProfile(TEST_PROFILE_ID)).error).toContain(
        "PAYPAL_EMULATOR_OFFLINE",
      );
      expect((await syncSandboxProfile(TEST_PROFILE_ID)).error).toContain(
        "PAYPAL_EMULATOR_OFFLINE",
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      delete process.env.PAYPAL_EMULATOR_OFFLINE;
    }
  });
});
