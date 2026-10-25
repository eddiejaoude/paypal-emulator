/**
 * A 403 from PayPal's reporting API, and the token behind it (#1024).
 *
 * Transaction Search and the balances read are gated on one scope,
 * `https://uri.paypal.com/services/reporting/search/read`, which an app only
 * gets in a token minted after the feature was ticked. PayPal hands the same
 * token back to every exchange until it expires, up to nine hours, and
 * PayPal Emulator's own cache kept it for as long again, so a developer who enabled
 * the feature and synced "a few minutes" later met the same 403 for hours,
 * told to wait a few minutes.
 *
 * Pinned here:
 *
 *   * the refused token is dropped for its own pair only, so the next call
 *     exchanges again while every other profile's token stays cached (the
 *     per-pair rule #837 set for a 401);
 *   * the copy follows the token's scopes: without the scope it names the
 *     feature, the token's mint time and PayPal's cache; with it, PayPal's
 *     three-hour publishing delay and nothing about enabling anything;
 *   * the sync menu's flag (`activeReportingScopeRefused`) is set by a
 *     scopeless refusal and cleared only by a token that carries the scope;
 *   * MINT_TOKEN_ACTION's terminate goes to the sandbox base with the app's
 *     own pair, never runs offline, and mints the replacement only when
 *     PayPal ended the old token.
 *
 * `fetch` is stubbed with a small model of PayPal: one token per app until
 * it is terminated, scoped or not depending on whether the feature was on
 * when it was minted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import {
  json,
  recordFetch,
  type RecordedCall,
} from "../support/fetch-recorder";

const env = vi.hoisted(() => ({
  API_BASE: "https://api-m.sandbox.paypal.com",
  offline: false,
}));

vi.mock("@/lib/env", () => ({
  getApiBase: async () => env.API_BASE,
  getSandboxApiBase: () => env.API_BASE,
  isOffline: async () => env.offline,
  getApprovalReturnUrls: () => ({
    returnUrl: "http://localhost:2999/approve",
    cancelUrl: "http://localhost:2999/approve?cancelled=1",
  }),
}));

// The active pair, stubbed at its one entry point as
// paypal-http-auth-retry.test.ts does. A second, named profile is read from
// the temp data dir's state file.
vi.mock("@/lib/credential-profiles", () => ({
  NO_SANDBOX_CREDENTIALS_MESSAGE:
    "No sandbox credentials: add a sandbox with + in the header.",
  resolveCredentials: async () => ({
    profileId: "reporting",
    label: "Reporting app",
    clientId: "client-id",
    secret: "client-secret",
  }),
}));

import {
  activeReportingScopeRefused,
  clearPayPalToken,
  endActivePayPalToken,
  fetchPayPalBalances,
  fetchPayPalTransactions,
  getPayPalToken,
  getPayPalTokenForProfile,
  TOKEN_TERMINATE_OFFLINE_MESSAGE,
} from "@/lib/paypal-api";
import { MINT_TOKEN_ACTION } from "@/lib/mode-copy";
import { REPORTING_SCOPE } from "@/lib/token-exchange";
import { setStoredProfiles, testProfile } from "../support/credential-profiles";
import { tempDataDir } from "../support/temp-data-dir";

tempDataDir("reporting-scope-refusal");

const PAYMENTS_SCOPE = "https://uri.paypal.com/services/payments/payment";
const OTHER_ID = "profile-other";

/**
 * PayPal, as far as these reads need it. `featureOn` is the app's
 * Transaction Search tick box; `issued` is the token PayPal is handing each
 * app, which keeps the scopes it was minted with until it is terminated.
 */
interface FakePayPal {
  featureOn: boolean;
  terminate: { status: number; body: unknown };
  calls: RecordedCall[];
}

function clientIdOf(call: RecordedCall): string {
  const basic = (call.headers.Authorization ?? "").replace(/^Basic /, "");
  const pair = Buffer.from(basic, "base64").toString("utf8");
  return pair.slice(0, pair.indexOf(":"));
}

function fakePayPal(featureOn: boolean): FakePayPal {
  const fake: FakePayPal = {
    featureOn,
    terminate: { status: 200, body: "" },
    calls: [],
  };
  const issued = new Map<string, { token: string; scoped: boolean }>();
  let minted = 0;
  fake.calls = recordFetch(
    (call) => {
      if (call.path === "/v1/oauth2/token") {
        const app = clientIdOf(call);
        let current = issued.get(app);
        if (!current) {
          minted += 1;
          current = {
            token: `${app}-TOKEN-${minted}`,
            scoped: fake.featureOn,
          };
          issued.set(app, current);
        }
        return json(200, {
          access_token: current.token,
          expires_in: 32_400,
          scope: current.scoped
            ? `${REPORTING_SCOPE} ${PAYMENTS_SCOPE}`
            : PAYMENTS_SCOPE,
        });
      }
      if (call.path === "/v1/oauth2/token/terminate") {
        if (fake.terminate.status === 200) {
          const ended = new URLSearchParams(call.body ?? "").get("token");
          for (const [app, current] of issued) {
            if (current.token === ended) issued.delete(app);
          }
        }
        return fake.terminate.body === ""
          ? new Response(null, { status: fake.terminate.status })
          : json(fake.terminate.status, fake.terminate.body);
      }
      if (call.path.startsWith("/v1/reporting/")) {
        const bearer = (call.headers.Authorization ?? "").replace(
          /^Bearer /,
          "",
        );
        const scoped = [...issued.values()].some(
          (current) => current.token === bearer && current.scoped,
        );
        return scoped
          ? json(200, { transaction_details: [], balances: [] })
          : json(403, { name: "NOT_AUTHORIZED" });
      }
      return json(404, {});
    },
    { base: env.API_BASE },
  );
  return fake;
}

function exchanges(fake: FakePayPal): RecordedCall[] {
  return fake.calls.filter((call) => call.path === "/v1/oauth2/token");
}

let reported: MockInstance<typeof console.error>;

beforeEach(() => {
  env.offline = false;
  clearPayPalToken();
  reported = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  reported.mockRestore();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearPayPalToken();
});

describe("a 403 on a reporting read drops that pair's token", () => {
  beforeEach(async () => {
    await setStoredProfiles([
      testProfile({
        id: OTHER_ID,
        label: "Other app",
        clientId: "client-other",
        secret: "secret-other",
      }),
    ]);
  });

  it.each([
    {
      read: "transactions",
      fetch: (t: string) => fetchPayPalTransactions(t, 7),
    },
    { read: "balances", fetch: (t: string) => fetchPayPalBalances(t) },
  ])(
    "$read: the next call exchanges again, and the other profile's token stays cached",
    async ({ fetch }) => {
      const fake = fakePayPal(false);
      const active = await getPayPalToken();
      const other = await getPayPalTokenForProfile(OTHER_ID);
      expect(exchanges(fake)).toHaveLength(2);

      await expect(fetch(active)).rejects.toThrow(/\(403\)/);

      // The active pair exchanges again (PayPal may well hand the same token
      // back: that is its cache, not PayPal Emulator's)...
      await getPayPalToken();
      expect(exchanges(fake).map(clientIdOf)).toEqual([
        "client-id",
        "client-other",
        "client-id",
      ]);
      // ...and the other app's token is still served from PayPal Emulator's cache.
      expect(await getPayPalTokenForProfile(OTHER_ID)).toBe(other);
      expect(exchanges(fake)).toHaveLength(3);
    },
  );
});

describe("the refusal says which case applies", () => {
  it("names the feature, the mint time and PayPal's token cache when the token lacks the scope", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-22T09:15:00.000Z"));
    fakePayPal(false);
    const token = await getPayPalToken();

    const failure = await fetchPayPalTransactions(token, 7).catch(
      (err: unknown) => err as Error,
    );

    const message = (failure as Error).message;
    expect(message).toMatch(
      /^PayPal refused Transaction Search for this app \(403\), so PayPal Emulator could not read its transactions\. /,
    );
    expect(message).toContain(
      "The token PayPal Emulator used, minted 2026-10-22 10:15 (Europe/London), does not carry the reporting scope",
    );
    expect(message).toContain('the "Transaction Search" feature on your app');
    expect(message).toContain(
      "or it was turned on after that token was minted",
    );
    // PayPal said the token lives 32 400s: it hands it back until then.
    expect(message).toContain("until it expires at 2026-10-22 19:15");
    expect(message).toContain("up to nine hours");
    expect(message).toContain(`press "${MINT_TOKEN_ACTION}" in the sync menu`);
    expect(message).not.toContain("a few minutes");
    expect(message).not.toContain("three hours");
    expect(message).not.toContain(token);
    expect(await activeReportingScopeRefused()).toBe(true);
  });

  it("points at PayPal's three-hour publishing delay, not at the feature, when the token carries the scope", async () => {
    fakePayPal(true);
    const token = await getPayPalToken();
    // A scoped token PayPal still refuses: the only honest reading left is
    // that the reporting side has not caught up.
    recordFetch(() => json(403, { name: "NOT_AUTHORIZED" }), {
      base: env.API_BASE,
    });

    const failure = await fetchPayPalBalances(token).catch(
      (err: unknown) => err as Error,
    );

    const message = (failure as Error).message;
    expect(message).toMatch(
      /^PayPal refused the balances read for this app \(403\), so PayPal Emulator could not read its balances\. /,
    );
    expect(message).toContain(
      "The token PayPal Emulator used carries the reporting scope, so Transaction Search is on for this app.",
    );
    expect(message).toContain("up to three hours to publish balances");
    expect(message).not.toContain("turned on after");
    expect(message).not.toContain(MINT_TOKEN_ACTION);
    expect(await activeReportingScopeRefused()).toBe(false);
  });
});

describe("a 403 on the replay after a 401 re-authentication", () => {
  it("drops the fresh token the caller never saw, sets the flag, and names its scopes", async () => {
    // PayPal ended the cached token (a developer's own terminate, or its
    // real expiry): 401, the HTTP client re-exchanges and replays, and the
    // fresh token is refused 403 for want of the scope.
    let minted = 0;
    const calls = recordFetch(
      (call) => {
        if (call.path === "/v1/oauth2/token") {
          minted += 1;
          return json(200, {
            access_token: `TOKEN-${minted}`,
            expires_in: 32_400,
            scope: PAYMENTS_SCOPE,
          });
        }
        return call.headers.Authorization === "Bearer TOKEN-1"
          ? json(401, { name: "AUTHENTICATION_FAILURE" })
          : json(403, { name: "NOT_AUTHORIZED" });
      },
      { base: env.API_BASE },
    );
    const token = await getPayPalToken();
    expect(token).toBe("TOKEN-1");

    const failure = await fetchPayPalTransactions(token, 7).catch(
      (err: unknown) => err as Error,
    );

    expect((failure as Error).message).toContain(
      "does not carry the reporting scope",
    );
    expect(await activeReportingScopeRefused()).toBe(true);
    // The refused TOKEN-2 is not served again: the next call exchanges.
    expect(await getPayPalToken()).toBe("TOKEN-3");
    expect(
      calls.filter((call) => call.path === "/v1/oauth2/token"),
    ).toHaveLength(3);
  });
});

describe("the sync menu's flag", () => {
  it("survives a re-exchange that hands back a scopeless token, and clears on a scoped one", async () => {
    const fake = fakePayPal(false);
    await fetchPayPalTransactions(await getPayPalToken(), 7).catch(() => null);
    expect(await activeReportingScopeRefused()).toBe(true);

    // The developer ticks the box, but PayPal hands the old token back.
    fake.featureOn = true;
    await getPayPalToken();
    expect(await activeReportingScopeRefused()).toBe(true);

    // Ended and minted again: the new token carries the scope.
    const ended = await endActivePayPalToken();
    expect(ended.scopes).toContain(REPORTING_SCOPE);
    expect(await activeReportingScopeRefused()).toBe(false);
  });

  it("is never set offline", async () => {
    env.offline = true;
    expect(await activeReportingScopeRefused()).toBe(false);
  });
});

describe(`${MINT_TOKEN_ACTION}: ending the token PayPal keeps handing out`, () => {
  it("terminates the current token with the app's own pair, then mints one that carries the new scope", async () => {
    const fake = fakePayPal(false);
    const old = await getPayPalToken();
    fake.featureOn = true;

    const ended = await endActivePayPalToken();

    const terminate = fake.calls.find(
      (call) => call.path === "/v1/oauth2/token/terminate",
    );
    expect(terminate?.url).toBe(`${env.API_BASE}/v1/oauth2/token/terminate`);
    expect(terminate?.method).toBe("POST");
    expect(clientIdOf(terminate as RecordedCall)).toBe("client-id");
    expect(terminate?.body).toBe(`token=${encodeURIComponent(old)}`);
    expect(ended.error).toBeNull();
    expect(ended.status).toBe(200);
    expect(ended.label).toBe("Reporting app");
    expect(ended.scopes).toContain(REPORTING_SCOPE);
    // The replacement is what PayPal Emulator now serves, without another exchange.
    const fresh = await getPayPalToken();
    expect(fresh).not.toBe(old);
    expect(exchanges(fake)).toHaveLength(2);
  });

  it("reports PayPal's refusal and mints nothing when PayPal will not end the token", async () => {
    const fake = fakePayPal(false);
    fake.terminate = {
      status: 400,
      body: { error: "invalid_request", error_description: "Bad token" },
    };
    const old = await getPayPalToken();

    const ended = await endActivePayPalToken();

    expect(ended.status).toBe(400);
    expect(ended.error).not.toBeNull();
    expect(ended.scopes).toBeNull();
    expect(exchanges(fake)).toHaveLength(1);
    expect(await getPayPalToken()).toBe(old);
  });

  it("never runs offline, so the emulator pair never reaches it", async () => {
    const fake = fakePayPal(false);
    env.offline = true;

    await expect(endActivePayPalToken()).rejects.toThrow(
      TOKEN_TERMINATE_OFFLINE_MESSAGE,
    );
    expect(fake.calls).toHaveLength(0);
  });
});
