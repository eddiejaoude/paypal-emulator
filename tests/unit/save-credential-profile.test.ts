/**
 * `saveCredentialProfile` — the one route into a stored credential, and the
 * only place PayPal Emulator finds out whether a pair is real.
 *
 * The order is the whole guarantee: shape hints, then a REAL sandbox token
 * exchange with the submitted pair, and only then a write. Nothing may be
 * persisted for a pair PayPal refuses — a stored-but-broken profile makes the
 * dashboard look connected and turns every later failure into a mystery.
 *
 * Two details are load-bearing enough to assert rather than describe:
 *   • the exchange goes to PayPal's SANDBOX host, not to whatever base the
 *     current (possibly offline) mode would resolve — a developer adding
 *     their first sandbox is by definition still in offline mode, and proving
 *     the pair against the emulator would accept anything;
 *   • the refusal names the Sandbox/Live mix-up, because that is what a 401
 *     here almost always is, and the two tabs of a PayPal app look identical.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";

tempDataDir("save-credential-profile", {
  environment: null,
  credentials: false,
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// The action refuses a non-local caller, which needs a request context.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

// Deferred so tempDataDir() above sets PAYPAL_EMULATOR_DATA_DIR before lib/state-store
// first reads it. Belt and braces since #285: the dir is resolved per use.
const {
  ACTIVE_PROFILE_KEY,
  CREDENTIAL_PROFILES_KEY,
  getDataSource,
  setConfig,
  setDataSource,
} = await import("@/lib/state-store");
const { listProfileSummaries, SANDBOX_ONLY_REFUSAL_MESSAGE } =
  await import("@/lib/credential-profiles");
const { getApiLogs } = await import("@/lib/api-log-store");
const { saveCredentialProfile } = await import("@/app/actions/credentials");

const CLIENT_ID = "AeXampleClientId0000000000000000000000007890";
const SECRET = "EPrivateSecret000000000000000000000000001234";

let calls: { url: string; auth: string | null }[] = [];

/** A `fetch` that answers everything with one canned response, and records. */
function respond(status: number, body: unknown) {
  return async (url: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(url), auth: headers.get("authorization") });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
}

beforeEach(async () => {
  calls = [];
  await setConfig(CREDENTIAL_PROFILES_KEY, "[]");
  await setConfig(ACTIVE_PROFILE_KEY, "");
});

describe("saveCredentialProfile", () => {
  it("proves the pair against the sandbox host, then persists it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        respond(200, {
          access_token: "A21AA",
          app_id: "APP-80W284485P519543T",
          expires_in: 32400,
          scope: "a b",
        }),
      ),
    );

    const result = await saveCredentialProfile({
      label: "Marketplace",
      clientId: CLIENT_ID,
      secret: SECRET,
      notes: "subs app",
      accountEmail: "sb-buyer@personal.example.com",
      activateAsDataSource: true,
    });

    expect(result).toMatchObject({
      success: true,
      profileId: "marketplace",
      appId: "APP-80W284485P519543T",
    });
    // The exchange went to PayPal's sandbox, not to the emulator base the
    // current (offline) mode would have resolved.
    expect(calls[0]?.url).toBe(
      "https://api-m.sandbox.paypal.com/v1/oauth2/token",
    );
    expect(calls[0]?.auth).toBe(
      `Basic ${Buffer.from(`${CLIENT_ID}:${SECRET}`).toString("base64")}`,
    );

    const [summary] = await listProfileSummaries();
    expect(summary).toMatchObject({
      label: "Marketplace",
      active: true,
      appId: "APP-80W284485P519543T",
      lastTestOk: true,
      notes: "subs app",
      accountEmail: "sb-buyer@personal.example.com",
    });
    expect(summary?.lastTestedAt).toBeTruthy();
    // The wizard says "connect me", so it is the one caller that moves the
    // data source.
    expect(await getDataSource()).toBe("real");
  });

  it("persists nothing and names the sandbox rule when PayPal refuses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        respond(401, {
          error: "invalid_client",
          error_description: "Client Authentication failed",
        }),
      ),
    );

    const result = await saveCredentialProfile({
      label: "Live pair",
      clientId: CLIENT_ID,
      secret: SECRET,
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe(SANDBOX_ONLY_REFUSAL_MESSAGE);
    expect(result.error).toContain("PayPal Emulator is sandbox-only");
    expect(await listProfileSummaries()).toEqual([]);
    // One attempt only: a refused pair is not a transient failure.
    expect(calls).toHaveLength(1);

    // The refused exchange is still recorded, with the pair-bearing Basic
    // header masked and never the credential itself.
    const [log] = await getApiLogs(5);
    expect(log).toMatchObject({
      method: "POST",
      path: "/v1/oauth2/token",
      status: 401,
      target: "sandbox",
      requestHeaders: { authorization: "Basic ••••••••" },
    });
    expect(JSON.stringify(log)).not.toContain(SECRET);
    expect(JSON.stringify(log)).not.toContain(CLIENT_ID);
  });

  it("answers a truncated paste from the shape hint, without a round trip", async () => {
    const fetchMock = vi.fn(respond(200, { access_token: "x" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await saveCredentialProfile({
      label: "Short",
      clientId: "abc",
      secret: SECRET,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("too short");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await listProfileSummaries()).toEqual([]);
  });

  it("refuses a nameless submission before anything else", async () => {
    const fetchMock = vi.fn(respond(200, { access_token: "x" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await saveCredentialProfile({
      label: "   ",
      clientId: CLIENT_ID,
      secret: SECRET,
    });

    expect(result).toEqual({
      success: false,
      error: "Give the sandbox a name.",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("activates a second sandbox without touching the data source", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(respond(200, { access_token: "A21AA", scope: "a" })),
    );

    // Seeded, not observed. This used to read the data source into `before`
    // and assert it came back unchanged — but the first test in this file
    // saves with `activateAsDataSource: true`, which persists "real", and
    // `beforeEach` resets only the two profile keys. So `before` was already
    // "real", and an action that unconditionally called setDataSource("real")
    // satisfied the assertion. Pinning "mock" is what makes the case able to
    // fail: "mock" is the one value the bug could not produce.
    await setDataSource("mock");

    const result = await saveCredentialProfile({
      label: "Second app",
      clientId: CLIENT_ID,
      secret: SECRET,
    });

    // No `app_id` in the answer is not a failure: PayPal does not always send
    // one, and the profile is still proven.
    expect(result).toMatchObject({ success: true, appId: null });
    // The developer is already running; silently switching the data source
    // would move the data every open page is showing.
    expect(await getDataSource()).toBe("mock");
    const [summary] = await listProfileSummaries();
    expect(summary?.active).toBe(true);
  });
});
