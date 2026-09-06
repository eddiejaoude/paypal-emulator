/**
 * The helpers behind #49's four online surfaces, tested where they decide
 * something: what a recorded token exchange says, what a countdown reads,
 * which Transaction Search filters are safe to send PayPal, and which
 * credential the next PayPal call will authenticate with.
 *
 * The profile tests drive the REAL state store against a throwaway data dir,
 * because the whole point of a profile is that it lives in the data directory
 * — a mocked store would prove nothing about the promise the Settings card
 * makes. What is asserted here is RESOLUTION: which of the stored profiles
 * wins, and what happens to that answer when the list changes underneath it.
 * How the list is persisted and normalised is
 * tests/unit/credential-profile-store.test.ts.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { at } from "../support/at";

import {
  describeExpiry,
  parseTokenExchange,
  shortScope,
} from "@/lib/token-exchange";
import {
  describeTransactionFilters,
  noTransactionFilters,
  parseTransactionFilters,
} from "@/lib/transaction-filters";
import {
  tempDataDir,
  TEST_CLIENT_ID,
  TEST_PROFILE_ID,
} from "../support/temp-data-dir";
import {
  clearStoredProfiles,
  restoreStoredProfile,
} from "../support/credential-profiles";

// lib/state-store resolves its file path at module load, so the data dir has
// to be set before credential-profiles is imported — hence the deferred
// import below, which is the pattern every store test in this suite uses.
tempDataDir("online-tooling", { environment: "sandbox", credentials: true });
const {
  addCredentialProfile,
  deleteCredentialProfile,
  listProfileSummaries,
  resolveCredentials,
  setActiveCredentialProfile,
} = await import("@/lib/credential-profiles");

describe("Transaction Search filters", () => {
  it("keeps PayPal's four status codes and drops anything else", () => {
    expect(parseTransactionFilters({ status: "s" })).toEqual({ status: "S" });
    expect(parseTransactionFilters({ status: "V" })).toEqual({ status: "V" });
    // PayPal documents D, P, S and V — "COMPLETED" is Studio's own vocabulary
    // and would be answered with a 400.
    expect(parseTransactionFilters({ status: "COMPLETED" })).toEqual({});
  });

  it("keeps a five-character transaction event code and drops the rest", () => {
    expect(parseTransactionFilters({ type: "t0006" })).toEqual({
      type: "T0006",
    });
    expect(parseTransactionFilters({ type: "T006" })).toEqual({});
    expect(parseTransactionFilters({ type: "CAPTURE" })).toEqual({});
  });

  it("upper-cases a three-letter currency and refuses other shapes", () => {
    expect(parseTransactionFilters({ currency: "eur" })).toEqual({
      currency: "EUR",
    });
    expect(parseTransactionFilters({ currency: "EURO" })).toEqual({});
    expect(parseTransactionFilters({ currency: "€€€" })).toEqual({});
  });

  it("treats blank and absent filters as unfiltered", () => {
    expect(parseTransactionFilters({ status: "", type: null })).toEqual({});
    expect(noTransactionFilters({})).toBe(true);
    expect(noTransactionFilters({ currency: "USD" })).toBe(false);
  });

  it("describes what the next sync will ask for", () => {
    expect(describeTransactionFilters({})).toBe("no PayPal-side filters");
    expect(
      describeTransactionFilters({
        status: "S",
        type: "T0006",
        currency: "USD",
      }),
    ).toBe("status S · type T0006 · currency USD");
  });
});

describe("the token inspector", () => {
  const entry = (
    responseBody: string,
    createdAt = "2026-03-17T10:00:00.000Z",
  ) => ({
    id: "req-1",
    method: "POST",
    path: "/v1/oauth2/token",
    status: 200,
    durationMs: 42,
    target: "sandbox",
    requestHeaders: {},
    requestBody: "grant_type=client_credentials",
    responseBody,
    createdAt,
  });

  it("reads the non-secret fields the redaction allow-list preserved", () => {
    const parsed = parseTokenExchange(
      entry(
        JSON.stringify({
          scope:
            "https://uri.paypal.com/services/reporting/search/read https://uri.paypal.com/services/applications/webhooks",
          access_token: "••••••••",
          token_type: "Bearer",
          app_id: "APP-80W284485P519543T",
          expires_in: 32400,
        }),
      ),
    );

    expect(parsed?.appId).toBe("APP-80W284485P519543T");
    expect(parsed?.scopes).toHaveLength(2);
    expect(parsed?.expiresInSeconds).toBe(32400);
    // createdAt + expires_in — nine hours later, to the second.
    expect(parsed?.expiresAt).toBe("2026-03-17T19:00:00.000Z");
    expect(parsed?.error).toBeNull();
  });

  it("reports the OAuth error rather than a blank row", () => {
    const parsed = parseTokenExchange({
      ...entry(
        JSON.stringify({
          error: "invalid_client",
          error_description: "Client Authentication failed",
        }),
      ),
      status: 401,
    });
    expect(parsed?.error).toBe("invalid_client: Client Authentication failed");
    expect(parsed?.expiresAt).toBeNull();
  });

  it("drops an exchange whose body cannot be read at all", () => {
    expect(parseTokenExchange(entry("<binary 4kB>"))).toBeNull();
  });

  it("shortens a PayPal scope URI to the permission it names", () => {
    expect(
      shortScope("https://uri.paypal.com/services/reporting/balances/read"),
    ).toBe("reporting/balances/read");
    expect(shortScope("openid")).toBe("openid");
  });

  it("counts a token's remaining life down, then past zero", () => {
    const at = Date.parse("2026-03-17T19:00:00.000Z");

    expect(describeExpiry("2026-03-17T19:00:00.000Z", at - 3_600_000)).toEqual({
      expired: false,
      label: "1h 0m left",
    });
    expect(describeExpiry("2026-03-17T19:00:00.000Z", at - 90_000)).toEqual({
      expired: false,
      label: "1m 30s left",
    });
    expect(describeExpiry("2026-03-17T19:00:00.000Z", at + 120_000)).toEqual({
      expired: true,
      label: "expired 2m 0s ago",
    });
    expect(describeExpiry(null)).toBeNull();
  });
});

describe("which credential the next PayPal call uses", () => {
  // Each case starts from the one seeded profile: these tests add, switch and
  // delete, and a leftover list would make the next one prove something else.
  beforeEach(restoreStoredProfile);

  it("resolves the one stored profile, and nothing at all once it is gone", async () => {
    const only = await resolveCredentials();
    expect(only?.profileId).toBe(TEST_PROFILE_ID);
    expect(only?.clientId).toBe(TEST_CLIENT_ID);

    // The `.env.local` pair used to answer here. It does not exist as a
    // credential any more, so an empty profile list resolves to nothing —
    // callers must see null and say "add a sandbox", not authenticate as a
    // half-configured process.
    await clearStoredProfiles();
    expect(await resolveCredentials()).toBeNull();
  });

  it("switches cleanly between two profiles", async () => {
    expect(
      await addCredentialProfile({
        label: "Marketplace sandbox",
        clientId: "marketplace-client-id-9876",
        secret: "marketplace-secret",
      }),
    ).toEqual({ id: "marketplace-sandbox" });

    expect(await setActiveCredentialProfile("marketplace-sandbox")).toBe(true);
    const active = await resolveCredentials();
    expect(active?.profileId).toBe("marketplace-sandbox");
    expect(active?.clientId).toBe("marketplace-client-id-9876");
    expect(active?.secret).toBe("marketplace-secret");

    // …and back, with no residue from the first switch.
    expect(await setActiveCredentialProfile(TEST_PROFILE_ID)).toBe(true);
    expect((await resolveCredentials())?.clientId).toBe(TEST_CLIENT_ID);

    // The summary the UI receives carries no secret, and masks the id.
    const marketplace = at(
      (await listProfileSummaries()).filter(
        (s) => s.id === "marketplace-sandbox",
      ),
      0,
    );
    expect(marketplace.maskedClientId).toBe("market••••••••9876");
    expect(JSON.stringify(marketplace)).not.toContain("marketplace-secret");
  });

  it("falls back to the first remaining profile when the active one is deleted", async () => {
    await addCredentialProfile({
      label: "Second app",
      clientId: "second-client-id-4321",
      secret: "second-secret",
    });
    expect(await setActiveCredentialProfile("second-app")).toBe(true);
    expect((await resolveCredentials())?.profileId).toBe("second-app");

    // Deleting the ACTIVE profile must not leave the selection dangling: the
    // old answer for that was `.env.local`, and there is no `.env.local`.
    await deleteCredentialProfile("second-app");
    const afterDelete = await resolveCredentials();
    expect(afterDelete?.profileId).toBe(TEST_PROFILE_ID);
    expect(afterDelete?.clientId).toBe(TEST_CLIENT_ID);
  });

  it("refuses an unnamed or half-filled profile, and an unknown selection", async () => {
    expect(
      await addCredentialProfile({ label: "  ", clientId: "id", secret: "s" }),
    ).toEqual({ error: "Give the profile a name." });
    expect(
      await addCredentialProfile({
        label: "No secret",
        clientId: "id",
        secret: "",
      }),
    ).toEqual({ error: "Both a client ID and a secret are required." });
    expect(await setActiveCredentialProfile("nope")).toBe(false);
    // A refused selection leaves the previous one alone.
    expect((await resolveCredentials())?.profileId).toBe(TEST_PROFILE_ID);
  });
});
