/**
 * Health's "PayPal API authentication" check on the sandbox target (#1023).
 *
 * It called `getPayPalToken()`, which answers from the process cache for up
 * to a token's lifetime, so after one success the check kept passing with
 * PayPal unreachable. And every failure read "Check your Client ID and Secret
 * are correct", so a timeout or a PayPal outage sent a developer to re-add a
 * working app. The check now makes a real, uncached exchange on every run and
 * says which of the two it was: PayPal refused the pair, or PayPal did not
 * answer.
 *
 * What it must NOT do is record a verdict on the profile: `lastTestOk` stays
 * `testCredentials`' to write, because Health runs on page loads, the rail
 * badge, MCP and the diagnostics export.
 *
 * `fetch` is the only seam: everything between Health and the wire is the
 * real code.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { tempDataDir, TEST_PROFILE_LABEL } from "../support/temp-data-dir";
import type { HealthCheck } from "@/types";

tempDataDir("health-api-auth", { environment: "sandbox", credentials: true });

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// Deferred so the tempDataDir() call above runs first, as every store-backed
// unit test here does: the stores resolve their data directory on import.
const { getHealthChecks } = await import("@/lib/paypal");
const { getPayPalToken, clearPayPalToken } = await import("@/lib/paypal-api");
const { CREDENTIAL_PROFILES_KEY, readCredentialProfiles, setConfig } =
  await import("@/lib/state-store");
const { getApiLogs, getUnseenRequestCount } =
  await import("@/lib/api-log-store");

const STATUS_PAGE = "https://www.paypal-status.com/product/sandbox";
const ADD_SANDBOX_FIX = "/dashboard/settings?tab=sandbox#sandbox-profiles";

const TOKEN_OK = {
  access_token: "A21AA-health-token",
  app_id: "APP-80W284485P519543T",
  expires_in: 32400,
};

/** A `fetch` that answers every token exchange with one canned response. */
function respond(status: number, body: unknown) {
  return vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
  );
}

/** A `fetch` that never gets an answer, the way the transport reports it. */
function unreachable(error: Error) {
  return vi.fn(async () => {
    throw error;
  });
}

/** undici's own shape for a DNS failure: the code survives only on `cause`. */
function dnsFailure(): Error {
  return new TypeError("fetch failed", {
    cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), {
      code: "ENOTFOUND",
    }),
  });
}

/** What the HTTP client's own deadline throws when it aborts the request. */
function timeout(): Error {
  return new DOMException("This operation was aborted", "AbortError");
}

async function apiAuth(): Promise<HealthCheck> {
  const check = (await getHealthChecks()).find((c) => c.id === "api-auth");
  expect(check).toBeDefined();
  return check!;
}

/** The trust state the Settings card and the rail badge render. */
function storedVerdict() {
  const [profile] = readCredentialProfiles();
  return {
    lastTestOk: profile?.lastTestOk,
    lastTestedAt: profile?.lastTestedAt,
  };
}

let reported: MockInstance<typeof console.error>;

beforeEach(() => {
  clearPayPalToken();
  // The failures below are logged for the terminal by design; keep the test
  // output readable and let the assertions read them where they matter.
  reported = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  reported.mockRestore();
});

describe("Health's PayPal API authentication check", () => {
  it("passes on a token PayPal issued for this run", async () => {
    const fetchMock = respond(200, TOKEN_OK);
    vi.stubGlobal("fetch", fetchMock);

    const check = await apiAuth();

    expect(check.status).toBe("pass");
    expect(check.detail).toMatch(/^Token exchange succeeded in \d+ms$/);
    expect(check.fixUrl).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks PayPal again on every run rather than reusing a token", async () => {
    const fetchMock = respond(200, TOKEN_OK);
    vi.stubGlobal("fetch", fetchMock);

    await apiAuth();
    await apiAuth();

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not pass from a warm token cache once PayPal is unreachable", async () => {
    // Warm the cache the way any dashboard call does.
    vi.stubGlobal("fetch", respond(200, TOKEN_OK));
    await expect(getPayPalToken()).resolves.toBe(TOKEN_OK.access_token);

    const fetchMock = unreachable(dnsFailure());
    vi.stubGlobal("fetch", fetchMock);
    const check = await apiAuth();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(check.status).not.toBe("pass");
    // The cache is still warm: the check simply does not read it.
    await expect(getPayPalToken()).resolves.toBe(TOKEN_OK.access_token);
  });

  it("fails on a 401, naming the app's credentials and the add-sandbox control", async () => {
    vi.stubGlobal(
      "fetch",
      respond(401, {
        error: "invalid_client",
        error_description: "Client Authentication failed",
      }),
    );

    const check = await apiAuth();

    expect(check.status).toBe("fail");
    expect(check.detail).toContain(
      `PayPal refused the credentials in "${TEST_PROFILE_LABEL}" (401)`,
    );
    expect(check.detail).toContain(
      "Add the sandbox again with + in the header.",
    );
    expect(check.detail).toMatch(/under reference [0-9a-f]{8}\.$/);
    expect(check.detail).not.toContain("invalid_client");
    expect(check.fixUrl).toBe(ADD_SANDBOX_FIX);
    expect(check.fixLabel).toBe("Open sandbox profiles");
  });

  it.each([
    { cause: "a DNS failure", fetch: () => unreachable(dnsFailure()) },
    { cause: "a timeout", fetch: () => unreachable(timeout()) },
    {
      cause: "a 500",
      fetch: () => respond(500, { name: "INTERNAL_SERVER_ERROR" }),
    },
    { cause: "a 503", fetch: () => respond(503, {}) },
  ])("warns on $cause without a verdict on the credentials", async (c) => {
    const fetchMock = c.fetch();
    vi.stubGlobal("fetch", fetchMock);

    const check = await apiAuth();

    expect(check.status).toBe("warn");
    expect(check.detail).toMatch(/^PayPal (did not answer|answered)/);
    expect(check.detail).toContain("That is not a verdict on them");
    expect(check.detail).not.toMatch(/refused|Client ID|Secret are correct/);
    expect(check.fixUrl).toBe(STATUS_PAGE);
    expect(check.fixLabel).toBe("PayPal sandbox status");
    // The status page is where Health renders "Check PayPal status"
    // (app/dashboard/health/page.tsx). Rendering the warning reads nothing
    // from paypal-status.com: the token exchange is the only call (#1192).
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(
      "paypal-status.com",
    );
  });

  it("fails on another status instead of a token, naming the status and not the credentials", async () => {
    vi.stubGlobal("fetch", respond(429, { name: "RATE_LIMIT_REACHED" }));

    const check = await apiAuth();

    expect(check.status).toBe("fail");
    expect(check.detail).toContain(
      `PayPal answered the token request for "${TEST_PROFILE_LABEL}" with 429 instead of a token`,
    );
    expect(check.detail).not.toMatch(/refused|Add the sandbox again/);
    expect(check.fixUrl).toBeUndefined();
  });
});

describe("Health never records a verdict on the profile", () => {
  it.each([
    { outcome: "a pass", fetch: () => respond(200, TOKEN_OK) },
    {
      outcome: "a 401",
      fetch: () => respond(401, { error: "invalid_client" }),
    },
    { outcome: "no answer", fetch: () => unreachable(dnsFailure()) },
  ])(
    "leaves lastTestOk and lastTestedAt as they were after $outcome",
    async (c) => {
      // Both directions: a profile last verified green stays green, and one
      // never verified stays unverified, whatever this run found.
      for (const seeded of [
        { lastTestOk: true, lastTestedAt: "2026-10-01T09:00:00.000Z" },
        { lastTestOk: false, lastTestedAt: null },
      ]) {
        await setConfig(
          CREDENTIAL_PROFILES_KEY,
          JSON.stringify(
            readCredentialProfiles().map((p) => ({ ...p, ...seeded })),
          ),
        );
        vi.stubGlobal("fetch", c.fetch());

        await apiAuth();

        expect(storedVerdict()).toEqual(seeded);
      }
    },
  );
});

describe("Health leaves the API log to the developer's app", () => {
  it.each([
    { outcome: "a pass", fetch: () => respond(200, TOKEN_OK) },
    {
      outcome: "a 401",
      fetch: () => respond(401, { error: "invalid_client" }),
    },
    { outcome: "no answer", fetch: () => unreachable(dnsFailure()) },
  ])(
    "writes no row and moves no unseen-request count after $outcome",
    async (c) => {
      // Health runs on every page load and every rail badge refresh. A row
      // per run pushed the app's own exchanges off the token inspector's
      // five and counted as "new" on the API Requests badge with nobody
      // having sent a request (#1085 review).
      const logged = await getApiLogs(50);
      const unseen = await getUnseenRequestCount();
      vi.stubGlobal("fetch", c.fetch());

      await apiAuth();

      expect(await getApiLogs(50)).toEqual(logged);
      expect(await getUnseenRequestCount()).toBe(unseen);
    },
  );
});

describe("Health does not wait out PayPal's client default", () => {
  it("warns after five seconds when the token endpoint never answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { promise: requested, resolve: markRequested } =
        Promise.withResolvers<void>();
      // A black-holed host: the request is accepted and nothing ever comes
      // back, so only the client's own deadline ends it.
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: string, init: RequestInit) => {
          const answer = Promise.withResolvers<Response>();
          markRequested();
          init.signal?.addEventListener("abort", () =>
            answer.reject(timeout()),
          );
          return answer.promise;
        }),
      );

      const pending = apiAuth();
      await requested;
      // Five seconds, not the client's fifteen: if the bound were missing,
      // `pending` would never settle and the test would time out.
      await vi.advanceTimersByTimeAsync(5_000);
      const check = await pending;

      expect(check.status).toBe("warn");
      expect(check.detail).toMatch(/^PayPal did not answer the token request/);
      expect(check.fixUrl).toBe(STATUS_PAGE);
    } finally {
      vi.useRealTimers();
    }
  });
});
