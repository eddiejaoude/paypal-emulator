/**
 * The helpers behind #49's four online surfaces, tested where they decide
 * something: what a recorded token exchange says, what a countdown reads,
 * which Transaction Search filters are safe to send PayPal, and how a
 * credential profile resolves.
 *
 * The profile tests drive the REAL state store against a throwaway data dir,
 * because the whole point of a profile is that it lives in the data directory
 * rather than in `.env.local` — a mocked store would prove nothing about the
 * promise the Settings card makes.
 */

import { describe, expect, it } from "vitest";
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
import { tempDataDir, TEST_CLIENT_ID } from "../support/temp-data-dir";

// lib/state-store resolves its file path at module load, so the data dir has
// to be set before credential-profiles is imported — hence the deferred
// import below, which is the pattern every store test in this suite uses.
tempDataDir("online-tooling", { environment: "sandbox", credentials: true });
const {
  addCredentialProfile,
  deleteCredentialProfile,
  ENV_PROFILE_ID,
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

describe("credential profiles", () => {
  it("resolves .env.local until a profile is selected, and back after it is deleted", async () => {
    const initial = await resolveCredentials();
    expect(initial.profileId).toBe(ENV_PROFILE_ID);
    expect(initial.clientId).toBe(TEST_CLIENT_ID);

    const added = await addCredentialProfile({
      label: "Marketplace sandbox",
      clientId: "marketplace-client-id-9876",
      secret: "marketplace-secret",
    });
    expect(added).toEqual({ id: "marketplace-sandbox" });

    expect(await setActiveCredentialProfile("marketplace-sandbox")).toBe(true);
    const active = await resolveCredentials();
    expect(active.clientId).toBe("marketplace-client-id-9876");
    expect(active.secret).toBe("marketplace-secret");

    // The summary the UI receives carries no secret, and masks the id.
    const summaries = await listProfileSummaries();
    const envSummary = at(summaries, 0);
    const profileSummary = at(summaries, 1);
    expect(envSummary.isEnv).toBe(true);
    expect(envSummary.active).toBe(false);
    expect(profileSummary.active).toBe(true);
    expect(profileSummary.maskedClientId).toBe("market••••••••9876");
    expect(JSON.stringify(profileSummary)).not.toContain("marketplace-secret");

    // Deleting the ACTIVE profile must not leave the selection dangling.
    await deleteCredentialProfile("marketplace-sandbox");
    const afterDelete = await resolveCredentials();
    expect(afterDelete.profileId).toBe(ENV_PROFILE_ID);
    expect(afterDelete.clientId).toBe(TEST_CLIENT_ID);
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
  });

  it("never mints the reserved `env` id, and never collides", async () => {
    const reserved = await addCredentialProfile({
      label: "env",
      clientId: "a",
      secret: "b",
    });
    const first = await addCredentialProfile({
      label: "Second app",
      clientId: "a",
      secret: "b",
    });
    const second = await addCredentialProfile({
      label: "Second app",
      clientId: "c",
      secret: "d",
    });

    expect(reserved).toEqual({ id: "env-profile" });
    expect(first).toEqual({ id: "second-app" });
    expect(second).toEqual({ id: "second-app-2" });
  });
});
