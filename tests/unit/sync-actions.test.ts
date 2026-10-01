/**
 * `app/actions/sync` — the boundaries of pulling real data, and what the
 * data source is left pointing at when it goes wrong (#288).
 *
 * The module is 113 lines of decisions with only its happy paths covered,
 * and every uncovered one has already been a bug:
 *
 *   • "offline is forced" used to mean "no credentials OR the env pin", so an
 *     agent asking `sync` for real data got sample data and a green tick.
 *     The pin reseeds; a missing profile REFUSES.
 *   • pulling real data flips the source to "real" before the first PayPal
 *     call, because `getApiBase` and `getPayPalToken` resolve off it. A
 *     failure after that flip has to put the developer back in the samples
 *     they were working in, and the failed run has to be recorded against
 *     the environment it was attempted in.
 *   • a sync type that crosses the type boundary as a bad string must not
 *     fall through the switch and strand the source in "real".
 *   • the two refusals of `switchToSandbox` used to share one message, which
 *     told a developer running with STUDIO_OFFLINE=1 to add credentials they
 *     already had.
 *   • `updateTransactionFilters` reached `.trim()` on whatever it was posted,
 *     so a non-string field answered a Server Action with a Next.js digest
 *     instead of a reason.
 *   • a full sync fetched all four types in one `Promise.all` and wrote them
 *     in a second, so the first rejection abandoned three finished fetches
 *     AND every store write: one broken type wrote nothing at all, recorded
 *     a total failure, and left the other three to be synced by hand.
 *
 * `fetch` is the seam and the stores are real, on a throwaway data dir: what
 * these actions do to the data source, the sync history and the stored rows
 * IS the contract, and a mocked store would assert that this file remembers
 * the action's own source.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tempDataDir, TEST_PROFILE_ID } from "../support/temp-data-dir";
import {
  clearStoredProfiles,
  restoreStoredProfile,
} from "../support/credential-profiles";
import { json, recordFetch } from "../support/fetch-recorder";
import type { SyncDataType, SyncRun } from "@/lib/sync-store";
import type * as PayPalApi from "@/lib/paypal-api";

tempDataDir("sync-actions", {
  environment: null,
  credentials: true,
  noForwardUrl: true,
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The actions refuse a non-local caller (assertLocalRequest, #525), which
// needs a request context to read a Host from: the dashboard's own loopback.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

// `fetch` stays the seam for every row below; this one export is spied so the
// ONE case it cannot reach is testable: the token mint throwing a value with
// no message. `paypalRequest` normalizes every transport failure into a
// `PayPalApiError` that carries a sentence, so a messageless throw can only
// be injected above it. Spread, so every other export stays genuine.
vi.mock("@/lib/paypal-api", async (importOriginal) => {
  const actual = await importOriginal<typeof PayPalApi>();
  return { ...actual, getPayPalToken: vi.fn(actual.getPayPalToken) };
});

// Deferred so tempDataDir() has set STUDIO_DATA_DIR before these modules
// first read it.
const {
  loadMockData,
  switchToSandbox,
  syncAll,
  syncDataType,
  updateSyncDays,
  updateTransactionFilters,
} = await import("@/app/actions/sync");
const {
  getAllSyncMeta,
  getConfig,
  getSyncedPlans,
  getSyncedWebhookEndpoints,
  getSyncRuns,
  getTransactionFilters,
  hasAnyPayments,
  replacePayments,
  replacePlans,
  replaceWebhookEndpoints,
  setConfig,
  setSyncMeta,
  setTransactionFilters,
  SYNC_DATA_TYPES,
} = await import("@/lib/sync-store");
const { getDataSource, setDataSource } = await import("@/lib/state-store");
const { withDbEnv } = await import("@/lib/db");
const { NO_SANDBOX_CREDENTIALS_MESSAGE } =
  await import("@/lib/credential-profiles");
const { OFFLINE_PIN_HINT } = await import("@/lib/mode-copy");
const { nowIso } = await import("@/lib/now");
const { getPayPalToken } = await import("@/lib/paypal-api");

/** One reporting record, as Transaction Search reports it. */
const TRANSACTION_PAGE = {
  transaction_details: [
    {
      transaction_info: {
        transaction_id: "TXN-SYNCED-1",
        transaction_event_code: "T0006",
        transaction_status: "S",
        transaction_amount: { value: "42.00", currency_code: "USD" },
        transaction_initiation_date: "2026-05-01T10:00:00+0000",
      },
      payer_info: { email_address: "buyer@example.com" },
    },
  ],
  total_pages: 1,
};

/** One ACTIVE plan, as /v1/billing/plans reports it. */
const PLAN_PAGE = {
  plans: [
    {
      id: "P-SYNCED-1",
      product_id: "PROD-1",
      name: "Pro monthly",
      status: "ACTIVE",
      create_time: "2026-04-01T00:00:00Z",
      billing_cycles: [
        {
          tenure_type: "REGULAR",
          frequency: { interval_unit: "MONTH", interval_count: 1 },
          pricing_scheme: {
            fixed_price: { value: "20.00", currency_code: "USD" },
          },
        },
      ],
    },
  ],
  total_pages: 1,
};

/** One registered endpoint, as /v1/notifications/webhooks reports it. */
const ENDPOINT_PAGE = {
  webhooks: [
    {
      id: "WH-SYNCED-1",
      url: "https://example.test/api/webhooks/paypal",
      event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }],
      create_time: "2026-04-01T00:00:00Z",
    },
  ],
};

/** One event PayPal still holds, as webhooks-events reports it. */
const EVENT_PAGE = {
  events: [
    {
      id: "EVT-SYNCED-1",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      create_time: "2026-05-01T10:00:00Z",
      resource: { id: "CAP-1", status: "COMPLETED" },
    },
  ],
};

/**
 * PayPal answering every route a sync touches. `broken` names a path
 * fragment to answer 500 for, which is how a failure lands mid-run with the
 * source already flipped.
 */
function stubPayPal(broken?: string): void {
  recordFetch((call) => {
    const target = call.url;
    if (target.includes("/v1/oauth2/token")) {
      return json(200, { access_token: "A21AA-token", expires_in: 0 });
    }
    if (broken && target.includes(broken)) {
      return json(500, { name: "INTERNAL_SERVICE_ERROR" });
    }
    if (target.includes("/v1/reporting/transactions")) {
      return json(200, TRANSACTION_PAGE);
    }
    if (target.includes("/v1/notifications/webhooks-events")) {
      return json(200, EVENT_PAGE);
    }
    if (target.includes("/v1/notifications/webhooks")) {
      return json(200, ENDPOINT_PAGE);
    }
    if (target.includes("/v1/billing/plans")) return json(200, PLAN_PAGE);
    throw new Error(`no stubbed answer for ${target}`);
  });
}

/** A `fetch` that fails the test if anything reaches it. */
function forbidNetwork(): void {
  recordFetch(() => {
    throw new Error("a PayPal call was made where none is allowed");
  });
}

/**
 * The most recent sync run recorded in the SANDBOX profile's history.
 *
 * Explicitly pinned, because that is the contract: the run belongs to the
 * environment the sync was attempted against, and each environment has its
 * own file. A read that just called `getSyncRuns()` would look in whichever
 * file the action left the data source pointing at — which, on the revert
 * path, is the offline one, holding somebody else's runs.
 */
async function lastSandboxRun(): Promise<SyncRun | undefined> {
  return withDbEnv({ sandbox: TEST_PROFILE_ID }, async () => {
    const [run] = await getSyncRuns(1);
    return run;
  });
}

beforeEach(async () => {
  vi.unstubAllEnvs();
  await restoreStoredProfile();
  await setDataSource("real");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("syncAll", () => {
  it("stores every data type and records the run", async () => {
    stubPayPal();

    const result = await syncAll();

    expect(result).toEqual({
      success: true,
      counts: {
        transactions: 1,
        plans: 1,
        webhook_endpoints: 1,
        webhook_events: 1,
      },
    });
    // The stores, not the return value: a sync that reported counts and
    // wrote nothing is the failure this pins.
    expect(await hasAnyPayments()).toBe(true);
    expect((await getSyncedPlans()).map((p) => p.id)).toEqual(["P-SYNCED-1"]);
    expect((await getSyncedWebhookEndpoints()).map((e) => e.id)).toEqual([
      "WH-SYNCED-1",
    ]);
    const meta = await getAllSyncMeta();
    expect(meta.find((m) => m.dataType === "webhook_events")?.recordCount).toBe(
      1,
    );
    expect((await lastSandboxRun())?.success).toBe(true);
  });

  it("reseeds the samples when the operator pinned offline", async () => {
    // The pin means there is no real account to reach whatever is stored, so
    // "sync" can only mean refreshing the samples. Nothing is asked of
    // PayPal, which is the half a success return alone would not show.
    forbidNetwork();
    vi.stubEnv("STUDIO_OFFLINE", "1");
    const before = nowIso();

    expect(await syncAll()).toEqual({ success: true, counts: {} });

    // The reseed is witnessed by the run IT records (`kind: "mock_load"`, see
    // lib/emulator/seed.ts), not by rows existing: the offline database may
    // already hold samples from another case in this file, so
    // `hasAnyPayments()` alone passes against a pin branch that did nothing.
    const [run] = await getSyncRuns(1);
    expect(run?.kind).toBe("mock_load");
    // Absent run gives "", which is below any ISO instant, so a
    // missing record fails here rather than passing on undefined.
    expect((run?.startedAt ?? "") >= before).toBe(true);
    expect(await hasAnyPayments()).toBe(true);
  });

  it("refuses without a stored profile instead of reseeding", async () => {
    // The distinction that broke the MCP `sync` tool's own promise: asking
    // for real data with nothing to authenticate as is a refusal, not
    // sample data and a green tick.
    forbidNetwork();
    await clearStoredProfiles();
    await setDataSource("mock");

    expect(await syncAll()).toEqual({
      success: false,
      error: NO_SANDBOX_CREDENTIALS_MESSAGE,
    });
    // And the refusal does not move the developer's mode.
    expect(await getDataSource()).toBe("mock");
  });

  it("attempts every type when one fails, and writes what landed", async () => {
    // The regression this whole file's fourth bullet is about. Transaction
    // Search is the type that really breaks: a sandbox app without it
    // enabled answers 403 there and serves plans, endpoints and events
    // happily, so "one type is broken" is the ordinary case, not the freak
    // one.
    //
    // Emptied first, so "the rows landed" cannot be satisfied by the rows an
    // earlier case in this file wrote into the same profile's file.
    await replacePayments([], "reporting", ["reporting"]);
    await replacePlans([]);
    await replaceWebhookEndpoints([]);
    // Same trick for the stamps: a sentinel count no sync produces, so
    // "this type stamped its own sync_meta" is not satisfied by a stamp left
    // behind by a successful case above.
    const UNTOUCHED = 99;
    for (const type of SYNC_DATA_TYPES) await setSyncMeta(type, UNTOUCHED);
    stubPayPal("/v1/reporting/transactions");

    const result = await syncAll();

    // Partial, and honest about both halves.
    expect(result.success).toBe(true);
    expect(result.counts).toEqual({
      plans: 1,
      webhook_endpoints: 1,
      webhook_events: 1,
    });
    expect(result.failures?.map((f) => f.type)).toEqual(["transactions"]);
    expect(result.failures?.[0]?.error).toBeTruthy();

    // The stores, not the return value: the three siblings were fetched AND
    // written, which the abandoned second `Promise.all` never did.
    expect((await getSyncedPlans()).map((p) => p.id)).toEqual(["P-SYNCED-1"]);
    expect((await getSyncedWebhookEndpoints()).map((e) => e.id)).toEqual([
      "WH-SYNCED-1",
    ]);
    // And the failed type wrote nothing, so it cannot claim a stamp for data
    // it never fetched.
    expect(await hasAnyPayments()).toBe(false);
    const meta = await getAllSyncMeta();
    const countOf = (type: SyncDataType) =>
      meta.find((m) => m.dataType === type)?.recordCount;
    expect(countOf("transactions")).toBe(UNTOUCHED);
    expect(countOf("plans")).toBe(1);
    expect(countOf("webhook_endpoints")).toBe(1);
    expect(countOf("webhook_events")).toBe(1);

    // ONE run, visibly partial: counts for what landed, failed, and the
    // failed type named. A clean tick here is how a developer ends up
    // debugging their integration against a data type that never arrived.
    const run = await lastSandboxRun();
    expect(run?.success).toBe(false);
    expect(run?.counts).toEqual({
      plans: 1,
      webhook_endpoints: 1,
      webhook_events: 1,
    });
    expect(run?.error).toContain("transactions");
  });

  it("stays on PayPal after a partial sync", async () => {
    // The revert exists for a run that reached nothing. Here PayPal answered
    // and three types were written, so going back to the emulator would hide
    // the rows this run just landed behind the sample set.
    await setDataSource("mock");
    stubPayPal("/v1/reporting/transactions");

    const result = await syncAll();

    expect(result.success).toBe(true);
    expect(result.failures?.map((f) => f.type)).toEqual(["transactions"]);
    expect(await getDataSource()).toBe("real");
  });

  it("returns to the samples when every type fails", async () => {
    // The source is flipped to "real" BEFORE the first call, so a transient
    // failure would otherwise strand a developer out of the samples they
    // were working in, looking at an empty sandbox database.
    //
    // "/v1/" is every data endpoint and none of the token exchange (answered
    // above the break in stubPayPal), so this is the whole run failing rather
    // than one type of it.
    await setDataSource("mock");
    stubPayPal("/v1/");

    const result = await syncAll();

    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
    expect(result.failures).toBeUndefined();
    expect(await getDataSource()).toBe("mock");
  });

  it("records the failed run before reverting the source", async () => {
    // The run belongs to the environment it was attempted against, and each
    // environment keeps its own history file: written first, while the
    // source still says "real".
    await setDataSource("real");
    stubPayPal("/v1/");

    await syncAll();

    const run = await lastSandboxRun();
    expect(run?.success).toBe(false);
    expect(run?.error).toBeTruthy();
    expect(run?.counts).toEqual({});
    // Nothing to revert to: a sync that started in sandbox mode stays there.
    expect(await getDataSource()).toBe("real");
  });

  it("boundary: a token mint that threw nothing quotable names the credentials", async () => {
    // The whole-run failure a bare "Sync failed" used to answer (#431). The
    // sentence is asserted through the HISTORY row as well as the result:
    // the row is what a developer reads days later on Sync History, and
    // "reload the page" would be the wrong next step there, which is why
    // this call site passes its own.
    await setDataSource("real");
    stubPayPal();
    vi.mocked(getPayPalToken).mockImplementationOnce(() => {
      throw "the mint vanished";
    });

    const result = await syncAll();

    const expected =
      "Studio could not get an access token for the sync. Check the " +
      "selected sandbox app's credentials in Settings, then sync again.";
    expect(result).toEqual({ success: false, error: expected });
    expect((await lastSandboxRun())?.error).toBe(expected);
  });
});

describe("syncDataType", () => {
  it.each([
    ["plans", { plans: 1 }],
    ["webhook_endpoints", { webhook_endpoints: 1 }],
    ["webhook_events", { webhook_events: 1 }],
    ["transactions", { transactions: 1 }],
  ] as const)("syncs %s alone", async (type, counts) => {
    // One type at a time is what the section refresh buttons call, and each
    // branch revalidates a different set of paths — so a branch that stored
    // the wrong slice, or reported another type's count, is what this holds.
    stubPayPal();

    expect(await syncDataType(type)).toEqual({ success: true, counts });
    expect((await lastSandboxRun())?.counts).toEqual(counts);
  });

  it("reverts the source when handed a type it does not know", async () => {
    // A bad value crossing the type boundary (an MCP call, a stale client
    // bundle) reaches the switch AFTER the flip to "real". Falling through
    // would leave the developer in sandbox mode with no data and no error.
    await setDataSource("mock");
    stubPayPal();

    const result = await syncDataType(
      "subscribers" as Parameters<typeof syncDataType>[0],
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("Unknown sync type: subscribers");
    expect(await getDataSource()).toBe("mock");
    expect((await lastSandboxRun())?.success).toBe(false);
  });

  it("boundary: a per-type throw with nothing quotable names the type", async () => {
    // The per-type sentence names the type the button asked for, so a call
    // site that passed the wrong phrase says "plans" for a transactions
    // refresh (#431).
    await setDataSource("mock");
    stubPayPal();
    vi.mocked(getPayPalToken).mockImplementationOnce(() => {
      throw "the mint vanished";
    });

    const result = await syncDataType("plans");

    expect(result).toEqual({
      success: false,
      error:
        "Studio could not sync plans. Check the selected sandbox app's " +
        "credentials in Settings, then sync again.",
    });
    expect(await getDataSource()).toBe("mock");
  });

  it("reseeds under the env pin, and reports the type asked for", async () => {
    forbidNetwork();
    vi.stubEnv("STUDIO_OFFLINE", "1");
    const before = nowIso();

    expect(await syncDataType("plans")).toEqual({
      success: true,
      counts: { plans: 0 },
    });

    // Same witness as the `syncAll` pin case, for the same reason.
    const [run] = await getSyncRuns(1);
    expect(run?.kind).toBe("mock_load");
    // Absent run gives "", which is below any ISO instant, so a
    // missing record fails here rather than passing on undefined.
    expect((run?.startedAt ?? "") >= before).toBe(true);
  });

  it("refuses without a stored profile", async () => {
    forbidNetwork();
    await clearStoredProfiles();

    expect(await syncDataType("plans")).toEqual({
      success: false,
      error: NO_SANDBOX_CREDENTIALS_MESSAGE,
    });
  });
});

describe("switching mode", () => {
  it("points every store at the offline database and seeds it once", async () => {
    // Non-destructive: the sandbox app's rows live in their own file, and
    // coming back shows the same offline.db state as before.
    forbidNetwork();

    await loadMockData();

    expect(await getDataSource()).toBe("mock");
    expect(await hasAnyPayments()).toBe(true);
  });

  it("switches to the sandbox without syncing", async () => {
    // Syncing is the caller's move. A switch that fetched would make the
    // EnvToggle's own conditional sync a double pull.
    forbidNetwork();
    await setDataSource("mock");

    expect(await switchToSandbox()).toEqual({ success: true });
    expect(await getDataSource()).toBe("real");
  });

  it("names the env pin, not the credentials, when the pin is what blocks it", async () => {
    // These two refusals shared one message, which told a developer running
    // with STUDIO_OFFLINE=1 to add credentials they already had.
    forbidNetwork();
    vi.stubEnv("STUDIO_OFFLINE", "1");

    expect(await switchToSandbox()).toEqual({
      success: false,
      error: OFFLINE_PIN_HINT,
    });
  });

  it("names the credentials when there is no stored profile", async () => {
    forbidNetwork();
    await clearStoredProfiles();

    expect(await switchToSandbox()).toEqual({
      success: false,
      error: NO_SANDBOX_CREDENTIALS_MESSAGE,
    });
    expect(await getDataSource()).toBe("real");
  });
});

describe("updateSyncDays", () => {
  it.each([
    [14, "14"],
    // Junk, zero and negative fall back to the window the sync itself uses.
    [0, "7"],
    [-5, "7"],
    [Number.NaN, "7"],
    // Clamped to what fetchPayPalTransactions clamps to: a stored 90 fetches
    // 31 days, so a label reading "Last 90 days" would be the same lie this
    // normalisation exists to prevent.
    [9999, "31"],
    [31, "31"],
    [1.9, "1"],
  ])("normalises %s to %s before storing it", async (input, stored) => {
    // One number reaches the settings page, the Overview's "covers the last
    // N days" and the next fetch, because they all read this key.
    forbidNetwork();
    // A sentinel first, so "stored the normalised value" cannot be confused
    // with "wrote nothing and left the previous case's value behind".
    await setConfig("sync_days", "999");

    await updateSyncDays(input);

    expect(await getConfig("sync_days", "unset")).toBe(stored);
  });
});

describe("updateTransactionFilters", () => {
  it("stores the filters normalised, and says what it stored", async () => {
    forbidNetwork();

    const result = await updateTransactionFilters({
      status: " s ",
      type: "t0006",
      currency: "usd",
    });

    expect(result.success).toBe(true);
    // Upper-cased and trimmed: what PayPal will be asked for, not what was
    // typed.
    expect(result.filters).toEqual({
      status: "S",
      type: "T0006",
      currency: "USD",
    });
    expect(await getTransactionFilters()).toEqual(result.filters);
  });

  it("refuses a field that is not text, and hands back the stored filters", async () => {
    // The form is re-rendered from this answer, so a refusal that returned
    // nothing would leave it showing filters the next sync will not send.
    // Before the shape check this reached `.trim()` and threw, which a
    // Server Action surfaces as a digest.
    forbidNetwork();
    await setTransactionFilters({ currency: "EUR" });

    const result = await updateTransactionFilters({
      status: 42 as unknown as string,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("must be text");
    expect(result.filters).toEqual({ currency: "EUR" });
    // And the store is untouched.
    expect(await getTransactionFilters()).toEqual({ currency: "EUR" });
  });

  it("refuses a payload that is not an object at all", async () => {
    forbidNetwork();

    const result = await updateTransactionFilters(
      null as unknown as Parameters<typeof updateTransactionFilters>[0],
    );

    expect(result.success).toBe(false);
    expect(result.filters).toBeDefined();
  });

  it("accepts the empty filter set, which is how a filter is cleared", async () => {
    forbidNetwork();
    await setTransactionFilters({ currency: "EUR" });

    const result = await updateTransactionFilters({});

    expect(result.success).toBe(true);
    expect(result.filters).toEqual({});
    expect(await getTransactionFilters()).toEqual({});
  });
});

describe("the active profile the run is pinned to", () => {
  it("writes the sync into the profile that was active when it started", async () => {
    // `withDbEnv` pins the whole run: every store write underneath used to
    // re-resolve the active profile at write time, so clicking Use on
    // another profile mid-sync wrote profile A's rows into profile B's file.
    // The narrow assertion here is that the pin is the ACTIVE profile —
    // sync-env-pinning.test.ts drives the mid-flight switch itself.
    stubPayPal();

    await syncDataType("plans");

    expect(await getConfig("active_credential_profile", "")).toBe(
      TEST_PROFILE_ID,
    );
    expect((await getSyncedPlans()).map((p) => p.id)).toEqual(["P-SYNCED-1"]);
  });
});
