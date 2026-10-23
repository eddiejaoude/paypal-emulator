/**
 * The Health page's `credentials` check on each API target (#1018).
 *
 * The emulator authenticates nothing, so a missing sandbox app is a supported
 * offline state: the check passes there, keeping its label and the sentence
 * that says where to add one. Against PayPal's sandbox the same absence
 * fails, because nothing else can be verified without a profile.
 *
 * Asserted through getHealthChecks and the shared summary the sidebar badge
 * renders, so "1 warn" is the number a developer sees, not a recount.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type { HealthCheck } from "@/types";
import type * as Env from "@/lib/env";

// No profile and no pin: the state the wizard's "Start offline instead"
// leaves, with no forward target either. The modules under test are imported
// inside each test, after this, as every tempDataDir file does: the data dir
// must be set before the first read of it.
tempDataDir("health-credentials-check", {
  environment: null,
  credentials: false,
  noForwardUrl: true,
});

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The real resolver, wrapped so one test can stand on the sandbox target.
// With no stored profile the resolver always answers "offline", so a sandbox
// target without an app is reachable only by saying so here.
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof Env>();
  return { ...actual, isOffline: vi.fn(actual.isOffline) };
});

// The offline branch measures the emulator with a real token request; answer
// it here so nothing leaves the process.
const fetchSpy = vi
  .spyOn(globalThis, "fetch")
  .mockImplementation(async () => new Response("{}", { status: 200 }));

afterEach(() => {
  fetchSpy.mockClear();
});

async function checksById(): Promise<Record<string, HealthCheck>> {
  const { getHealthChecks } = await import("@/lib/paypal");
  return Object.fromEntries((await getHealthChecks()).map((c) => [c.id, c]));
}

describe("the credentials health check", () => {
  it("passes on the emulator with no sandbox app, and says where to add one", async () => {
    const { setDataSource } = await import("@/lib/state-store");
    await setDataSource("mock");
    const { NO_SANDBOX_CREDENTIALS_MESSAGE } =
      await import("@/lib/credential-profiles");

    const byId = await checksById();

    expect(byId.credentials).toMatchObject({
      status: "pass",
      label: "No sandbox app (not needed by the emulator)",
      detail: NO_SANDBOX_CREDENTIALS_MESSAGE,
    });
  });

  it("leaves the missing forward target as the one warning a fresh offline start shows", async () => {
    const { summarizeHealthChecks, healthBadgeLabel } =
      await import("@/lib/health-summary");

    const checks = Object.values(await checksById());

    expect(checks.filter((c) => c.status === "warn").map((c) => c.id)).toEqual([
      "forward-url",
    ]);
    expect(healthBadgeLabel(summarizeHealthChecks(checks))).toBe("1 warn");
  });

  it("still fails on the sandbox target with no stored app", async () => {
    const { isOffline } = await import("@/lib/env");
    vi.mocked(isOffline).mockResolvedValueOnce(false);
    const { NO_SANDBOX_CREDENTIALS_MESSAGE } =
      await import("@/lib/credential-profiles");

    const byId = await checksById();

    expect(byId.credentials).toMatchObject({
      status: "fail",
      label: "Sandbox profile configured",
      detail: NO_SANDBOX_CREDENTIALS_MESSAGE,
    });
    // Nothing is measured against PayPal without a profile.
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
