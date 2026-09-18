/**
 * "Test credentials" has to record what it found.
 *
 * `lastTestedAt` / `lastTestOk` / `appId` used to be written in exactly one
 * place — the insert inside `saveCredentialProfile` — so the badge meant
 * "when this profile was saved", never "when it last worked". That misled a
 * developer in both directions:
 *
 *   • a profile written into state.json outside the add flow carries no
 *     verdict, and the sidebar tooltip and the Settings card both tell the
 *     developer to run Test credentials. It passed, and the profile still
 *     read `sandbox ?` and "Verified: Never" — permanently, because
 *     delete-and-re-add was the only way out;
 *   • a secret rotated or revoked at PayPal after the save kept a green
 *     "Verified: yes <date>" while every real call 401'd.
 *
 * Both directions are asserted here. The failing one is also what makes the
 * "Failed" branch on the Settings card and the profile row reachable at all:
 * before this, nothing ever wrote `lastTestedAt` together with
 * `lastTestOk: false`, so those branches were dead code.
 *
 * `appId` is asserted to SURVIVE a failure. A refused exchange returns no
 * `app_id`, and blanking it would erase which PayPal app the pair belongs to
 * — the one identity that answers "which of my apps is this?", and the thing
 * a developer needs precisely when the pair has stopped working.
 *
 * And one thing that must NOT be recorded: a failure to ask. A timeout, a
 * DNS failure or PayPal being down carries no verdict on the credentials,
 * but it was written down as one, so a dropped wifi connection flipped a
 * good profile to the red "Failed" the card reserves for "refused by
 * PayPal". The button still reports the failure; the profile keeps the trust
 * state it earned.
 *
 * The exchange itself is stubbed: what is under test is the write-back, not
 * the HTTP client (tests/unit/paypal-http-auth-retry.test.ts owns that).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  tempDataDir,
  TEST_PROFILE_ID,
  TEST_PROFILE_LABEL,
} from "../support/temp-data-dir";
import type * as PayPalHttp from "@/lib/paypal-http";

// A stored profile carrying no verdict: `credentials: true` writes the pair
// straight into state.json with no token exchange behind it, so
// `lastTestOk` is false and `lastTestedAt` and `appId` are null. Every UI
// path proves the pair inside `saveCredentialProfile` before storing it, so
// a profile written into state.json outside the add flow is the only way to
// reach this shape — which is exactly the shape "Test credentials" has to
// be able to move.
tempDataDir("credential-test-verification", {
  environment: "sandbox",
  credentials: true,
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// The action refuses a non-local caller, which needs a request context.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

// `fetch` is the seam for every case below; `paypalRequest` is spied for the
// ONE it cannot reach. That client normalises every transport failure into a
// `PayPalApiError` carrying a sentence, so the messageless throw the
// exchange's own fallback answers can only be injected above it. Spread, so
// every other export stays genuine.
vi.mock("@/lib/paypal-http", async (importOriginal) => {
  const actual = await importOriginal<typeof PayPalHttp>();
  return { ...actual, paypalRequest: vi.fn(actual.paypalRequest) };
});

// Deferred so the tempDataDir() call above runs first. Belt and braces since
// #285: lib/state-store resolves its file path per use.
const { CREDENTIAL_PROFILES_KEY, readCredentialProfiles, setConfig } =
  await import("@/lib/state-store");
const { listProfileSummaries } = await import("@/lib/credential-profiles");
const { testCredentials } = await import("@/app/actions/credentials");
const { paypalRequest } = await import("@/lib/paypal-http");

/** The active profile as the UI receives it. */
async function activeSummary() {
  const summaries = await listProfileSummaries();
  return summaries.find((s) => s.active) ?? null;
}

/** A `fetch` that answers the token exchange with one canned response. */
function respond(status: number, body: unknown) {
  return vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
  );
}

const TOKEN_OK = {
  access_token: "A21AA-test-token",
  app_id: "APP-80W284485P519543T",
  expires_in: 32400,
  scope: "https://uri.paypal.com/services/payments/payment",
};

const TOKEN_401 = {
  error: "invalid_client",
  error_description: "Client Authentication failed",
};

beforeEach(async () => {
  // Back to "never verified" before each case, so no test can pass on a
  // residue the previous one left. Written through the persistence layer
  // rather than through `recordCredentialTest`: arranging with the function
  // under test would make this file pass on the pre-fix code, where that
  // function did not exist at all — the assertions below are what has to
  // carry the proof.
  const profiles = readCredentialProfiles().map((p) => ({
    ...p,
    appId: null,
    lastTestedAt: null,
    lastTestOk: false,
  }));
  await setConfig(CREDENTIAL_PROFILES_KEY, JSON.stringify(profiles));
});

describe("testCredentials records the outcome on the profile", () => {
  it("flips an unverified profile to verified, with the app id PayPal reported", async () => {
    vi.stubGlobal("fetch", respond(200, TOKEN_OK));

    const before = await activeSummary();
    // The shape the fixture wrote into state.json with no exchange behind
    // it, and what the sidebar renders as `sandbox ?`.
    expect(before).toMatchObject({
      id: TEST_PROFILE_ID,
      label: TEST_PROFILE_LABEL,
      lastTestOk: false,
      lastTestedAt: null,
      appId: null,
    });

    const result = await testCredentials();
    expect(result.success).toBe(true);

    const after = await activeSummary();
    expect(after).toMatchObject({
      lastTestOk: true,
      appId: "APP-80W284485P519543T",
    });
    // A timestamp, so "Verified: <date>" has something to render.
    expect(after?.lastTestedAt).toBeTruthy();
    expect(Number.isNaN(Date.parse(after!.lastTestedAt!))).toBe(false);
  });

  it("flips a verified profile to failed when PayPal refuses the pair", async () => {
    // Get it green first, the way a successful save or test would.
    vi.stubGlobal("fetch", respond(200, TOKEN_OK));
    await testCredentials();
    const verified = await activeSummary();
    expect(verified).toMatchObject({
      lastTestOk: true,
      appId: "APP-80W284485P519543T",
    });

    // Now the secret is rotated at PayPal: same stored pair, 401 in reply.
    vi.stubGlobal("fetch", respond(401, TOKEN_401));

    const result = await testCredentials();
    expect(result.success).toBe(false);

    const after = await activeSummary();
    // Not green any more. This is the combination the "Failed" branches on
    // the Settings card and the profile row render, and the combination
    // nothing could produce before.
    expect(after?.lastTestOk).toBe(false);
    expect(after?.lastTestedAt).toBeTruthy();
    // The app the pair belongs to is still known — a failed exchange carries
    // no `app_id`, and forgetting it would drop the identity the developer
    // needs to work out WHICH app just stopped authenticating.
    expect(after?.appId).toBe("APP-80W284485P519543T");
  });

  it("records nothing when PayPal never answered", async () => {
    // Green first, so there is a verdict to lose.
    vi.stubGlobal("fetch", respond(200, TOKEN_OK));
    await testCredentials();
    const verified = await activeSummary();
    expect(verified?.lastTestOk).toBe(true);

    // Now the developer's wifi drops (or DNS fails, or PayPal is down): the
    // exchange never reaches an HTTP status at all.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );

    const result = await testCredentials();
    // The developer is still told the test failed — that is what the button
    // was pressed for.
    expect(result.success).toBe(false);
    expect(result.status).toBe(0);

    // …but nothing was written. "Failed" on the Settings card and `sandbox ?`
    // in the sidebar mean "PayPal refused this pair", and a network that
    // never carried the question is no evidence about the pair: recording it
    // turned a perfectly good profile red until the next successful test.
    const after = await activeSummary();
    expect(after?.lastTestOk).toBe(true);
    expect(after?.lastTestedAt).toBe(verified?.lastTestedAt);
    expect(after?.appId).toBe("APP-80W284485P519543T");
  });

  it("boundary: a throw with nothing to quote names the pair as the next step", async () => {
    // Green first, so there is a verdict this must not overwrite.
    vi.stubGlobal("fetch", respond(200, TOKEN_OK));
    await testCredentials();

    vi.mocked(paypalRequest).mockImplementationOnce(() => {
      throw "the client vanished";
    });

    const result = await testCredentials();

    // "The token exchange failed." named what failed and gave nothing to do
    // about it (#431). The pair is what the reader controls here, so
    // "reload the page" is not this surface's next step.
    expect(result).toMatchObject({
      success: false,
      status: 0,
      error:
        "Studio could not complete the token exchange. Check the client id " +
        "and secret, then test the app again.",
    });
    // Still no verdict recorded: a throw that never reached PayPal is no
    // evidence about the credentials, exactly as for the network case above.
    expect((await activeSummary())?.lastTestOk).toBe(true);
  });
});
