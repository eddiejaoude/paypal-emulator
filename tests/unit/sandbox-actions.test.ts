import { beforeEach, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { SECOND_PROFILE_ID, TEST_PROFILE_ID } from "../support/temp-data-dir";

tempDataDir("sandbox-actions", {
  environment: "sandbox",
  credentials: true,
  profiles: 2,
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

const { checkAllSandboxProfiles, checkSandboxProfile, syncSandboxProfile } =
  await import("@/app/actions/sync");
const { ALL_SANDBOX_CONCURRENCY } = await import("@/lib/sandbox-comparison");
const { clearPayPalToken } = await import("@/lib/paypal-api");
const { withDbEnv } = await import("@/lib/db");
const { activeProfileIdSync, setConfig, ACTIVE_PROFILE_KEY } =
  await import("@/lib/state-store");
const { getSyncRuns, getSyncedPlans } = await import("@/lib/sync-store");

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stubPayPal(options: { failSecond?: boolean; hold?: boolean } = {}): {
  release: () => void;
  maxActive: () => number;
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
        return response({ plans: [], total_pages: 1 });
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
  return { release, maxActive: () => peak };
}

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearPayPalToken();
  await setConfig(ACTIVE_PROFILE_KEY, TEST_PROFILE_ID);
});
describe("all-sandbox actions", () => {
  it("pins credentials and local data to a non-active profile during an active switch", async () => {
    stubPayPal();
    const outcome = await syncSandboxProfile(SECOND_PROFILE_ID, "plans");
    expect(outcome.success).toBe(true);
    expect(activeProfileIdSync()).toBe(TEST_PROFILE_ID);
    expect(
      await withDbEnv({ sandbox: SECOND_PROFILE_ID }, getSyncedPlans),
    ).toEqual([]);
    expect(
      await withDbEnv({ sandbox: TEST_PROFILE_ID }, () => getSyncRuns(10)),
    ).toEqual([]);
    expect(
      await withDbEnv({ sandbox: SECOND_PROFILE_ID }, () => getSyncRuns(10)),
    ).toHaveLength(1);
  });

  it("checks every profile with bounded concurrency", async () => {
    const held = stubPayPal({ hold: true });
    const pending = checkAllSandboxProfiles();
    await Promise.resolve();
    held.release();
    const result = await pending;
    expect(result.outcomes).toHaveLength(2);
    expect(held.maxActive()).toBeLessThanOrEqual(ALL_SANDBOX_CONCURRENCY);
    expect(
      result.outcomes.every((outcome) => outcome.checkedAt.length > 0),
    ).toBe(true);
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

  it("rejects the emulator id without opening offline data", async () => {
    vi.unstubAllGlobals();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockClear();
    const result = await checkSandboxProfile("offline");
    expect(result.success).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses named-profile work while STUDIO_OFFLINE pins the emulator", async () => {
    process.env.STUDIO_OFFLINE = "1";
    try {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      expect((await checkSandboxProfile(TEST_PROFILE_ID)).error).toContain(
        "STUDIO_OFFLINE",
      );
      expect((await syncSandboxProfile(TEST_PROFILE_ID)).error).toContain(
        "STUDIO_OFFLINE",
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      delete process.env.STUDIO_OFFLINE;
    }
  });
});
