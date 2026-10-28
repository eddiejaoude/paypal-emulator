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
 *     told a developer running with PAYPAL_EMULATOR_OFFLINE=1 to add credentials they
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
import { revalidatePath } from "next/cache";
import { tempDataDir, TEST_PROFILE_ID } from "../support/temp-data-dir";
import {
  clearStoredProfiles,
  restoreStoredProfile,
  setStoredProfiles,
  testProfile,
} from "../support/credential-profiles";
import { json, recordFetch } from "../support/fetch-recorder";
import type { RecordedCall } from "../support/fetch-recorder";
import { dueResumeTypes } from "@/lib/sync-data-types";
import type { SyncDataType, SyncRun } from "@/lib/sync-store";
import type * as PayPalApi from "@/lib/paypal-api";
import type * as SyncDataTypes from "@/lib/sync-data-types";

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

// Spied and left genuine, so a test can tell when a returning tab's resume
// has read what is due: after its own refusal checks, and on its way into the
// single-flight guard.
vi.mock("@/lib/sync-data-types", async (importOriginal) => {
  const actual = await importOriginal<typeof SyncDataTypes>();
  return { ...actual, dueResumeTypes: vi.fn(actual.dueResumeTypes) };
});

// A fake cloudflared, so "the tunnel is up" is a state this file can reach
// without a Cloudflare connection: `quick()` hands back a process that
// announces its public URL on the next microtask, after lib/tunnel has
// attached its listeners. `bin` names a file that exists (this Node binary),
// which is all the manager checks before spawning.
const fakeCloudflared = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;
  const TUNNEL_URL = "https://paypal-emulator-818.trycloudflare.com";
  return {
    TUNNEL_URL,
    quick() {
      const listeners = new Map<string, Listener[]>();
      const tunnel = {
        on(event: string, fn: Listener) {
          listeners.set(event, [...(listeners.get(event) ?? []), fn]);
          return tunnel;
        },
        once(event: string, fn: Listener) {
          return tunnel.on(event, fn);
        },
        stop() {},
      };
      queueMicrotask(() => {
        for (const fn of listeners.get("url") ?? []) fn(TUNNEL_URL);
      });
      return tunnel;
    },
  };
});
vi.mock("cloudflared", () => ({
  Tunnel: { quick: fakeCloudflared.quick },
  bin: process.execPath,
}));

// Deferred so tempDataDir() has set PAYPAL_EMULATOR_DATA_DIR before these modules
// first read it.
const {
  loadMockData,
  switchToSandbox,
  syncAll,
  syncDataType,
  syncDueOnResume,
  updateSyncDays,
  updateTransactionFilters,
} = await import("@/app/actions/sync");
const { switchCredentialProfile } = await import("@/app/actions/credentials");
const { startTunnel } = await import("@/app/actions/tunnel");
const { getRegisteredTunnelWebhook, getTunnelState, stopCloudflared } =
  await import("@/lib/tunnel");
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
const {
  ACTIVE_PROFILE_KEY,
  addOwnedTunnelWebhook,
  getDataSource,
  getOwnedTunnelWebhooks,
  removeOwnedTunnelWebhook,
  setDataSource,
} = await import("@/lib/state-store");
const { getDb, withDbEnv } = await import("@/lib/db");
const { eventBus, REFRESH_UI } = await import("@/lib/event-bus");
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("syncAll", () => {
  it("stores every data type and records the run", async () => {
    stubPayPal();

    const result = await syncAll("manual");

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
    vi.stubEnv("PAYPAL_EMULATOR_OFFLINE", "1");
    const before = nowIso();

    expect(await syncAll("manual")).toEqual({ success: true, counts: {} });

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

    expect(await syncAll("manual")).toEqual({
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

    const result = await syncAll("manual");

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

    const result = await syncAll("manual");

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

    const result = await syncAll("manual");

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

    await syncAll("manual");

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

    const result = await syncAll("manual");

    const expected =
      "PayPal Emulator could not get an access token for the sync. Check the " +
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

    expect(await syncDataType(type, "manual")).toEqual({
      success: true,
      counts,
    });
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
      "manual",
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

    const result = await syncDataType("plans", "manual");

    expect(result).toEqual({
      success: false,
      error:
        "PayPal Emulator could not sync plans. Check the selected sandbox app's " +
        "credentials in Settings, then sync again.",
    });
    expect(await getDataSource()).toBe("mock");
  });

  it("reseeds under the env pin, and reports the type asked for", async () => {
    forbidNetwork();
    vi.stubEnv("PAYPAL_EMULATOR_OFFLINE", "1");
    const before = nowIso();

    expect(await syncDataType("plans", "manual")).toEqual({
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

    expect(await syncDataType("plans", "manual")).toEqual({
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
    // with PAYPAL_EMULATOR_OFFLINE=1 to add credentials they already had.
    forbidNetwork();
    vi.stubEnv("PAYPAL_EMULATOR_OFFLINE", "1");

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

/**
 * Going back online with the tunnel up (#818). A tunnel started offline holds
 * no PayPal registration, because offline there is no PayPal to register
 * with, and "Go back online" used to flip only the data source: sandbox
 * events then never reached the tunnel, with no error to say why, until the
 * developer stopped and started it by hand.
 *
 * cloudflared is the fake above, `fetch` is PayPal, and everything between
 * them (the tunnel manager, the registration helper, the owned-endpoint
 * list) is real.
 */
describe("going back online with the tunnel up", () => {
  const ENDPOINT_URL = `${fakeCloudflared.TUNNEL_URL}/api/webhooks/paypal`;

  /**
   * PayPal, for the tunnel and for a sync: `endpoints` is what the webhook
   * list answers, `createdId` the id a create mints, and a `refusal` body
   * turns the create into the 400 PayPal sends at its cap. Each app's token
   * is minted from its client id, so a request says which app it went out as.
   */
  function stubWebhookApi(
    options: {
      endpoints?: unknown[];
      createdId?: string;
      refusal?: unknown;
    } = {},
  ): RecordedCall[] {
    return recordFetch((call) => {
      const target = call.url;
      if (target.includes("/v1/oauth2/token")) {
        const basic = (call.headers.Authorization ?? "").replace(/^Basic /, "");
        const clientId = Buffer.from(basic, "base64").toString().split(":")[0];
        return json(200, { access_token: `AT-${clientId}`, expires_in: 0 });
      }
      if (target.includes("/v1/reporting/transactions")) {
        return json(200, TRANSACTION_PAGE);
      }
      if (target.includes("/v1/notifications/webhooks-events")) {
        return json(200, EVENT_PAGE);
      }
      if (target.includes("/v1/billing/plans")) return json(200, PLAN_PAGE);
      if (target.includes("/v1/notifications/webhooks")) {
        if (call.method === "GET") {
          return json(200, { webhooks: options.endpoints ?? [] });
        }
        if (call.method === "POST") {
          return options.refusal
            ? json(400, options.refusal)
            : json(201, {
                id: options.createdId ?? "WH-TUNNEL-1",
                url: ENDPOINT_URL,
              });
        }
        if (call.method === "DELETE")
          return new Response(null, { status: 204 });
      }
      throw new Error(`no stubbed answer for ${call.method} ${target}`);
    });
  }

  const creates = (calls: RecordedCall[]) =>
    calls.filter(
      (call) =>
        call.method === "POST" &&
        call.url.includes("/v1/notifications/webhooks"),
    );

  /** Start the tunnel while PayPal Emulator is on the emulator, as a developer does. */
  async function startTunnelOffline(): Promise<void> {
    await setDataSource("mock");
    forbidNetwork();
    const state = await startTunnel();
    // The precondition the bug needs: up, and registered nowhere.
    expect(state).toMatchObject({
      active: true,
      url: fakeCloudflared.TUNNEL_URL,
      webhookId: null,
      webhookError: null,
    });
    vi.unstubAllGlobals();
  }

  beforeEach(async () => {
    stopCloudflared();
    for (const entry of await getOwnedTunnelWebhooks()) {
      await removeOwnedTunnelWebhook(entry.id);
    }
  });

  afterEach(() => stopCloudflared());

  it("registers the tunnel's webhook under the active profile", async () => {
    await startTunnelOffline();
    const calls = stubWebhookApi();

    expect(await switchToSandbox()).toEqual({ success: true });

    expect(creates(calls)).toHaveLength(1);
    expect(JSON.parse(creates(calls)[0]?.body ?? "{}")).toMatchObject({
      url: ENDPOINT_URL,
    });
    expect(getRegisteredTunnelWebhook()).toEqual({
      id: "WH-TUNNEL-1",
      profileId: TEST_PROFILE_ID,
    });
    expect(getTunnelState().webhookError).toBeNull();
    // Owned, so a stop deletes it and the next start's sweep can find it.
    expect(await getOwnedTunnelWebhooks()).toEqual([
      { id: "WH-TUNNEL-1", profileId: TEST_PROFILE_ID },
    ]);
  });

  it("adopts the endpoint already registered for this URL instead of creating a second", async () => {
    await startTunnelOffline();
    await addOwnedTunnelWebhook("WH-KEPT", TEST_PROFILE_ID);
    const calls = stubWebhookApi({
      endpoints: [
        {
          id: "WH-KEPT",
          url: ENDPOINT_URL,
          event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }],
        },
      ],
    });

    expect(await switchToSandbox()).toEqual({ success: true });

    // PayPal refuses a second endpoint for the same URL as a duplicate, and
    // even if it did not, two endpoints on one tunnel leave one id slot.
    expect(creates(calls)).toEqual([]);
    expect(getRegisteredTunnelWebhook()).toEqual({
      id: "WH-KEPT",
      profileId: TEST_PROFILE_ID,
    });
    expect(getTunnelState().webhookError).toBeNull();
  });

  it("boundary: names PayPal's refusal in the tunnel state and still goes online", async () => {
    await startTunnelOffline();
    stubWebhookApi({
      refusal: {
        name: "WEBHOOK_NUMBER_LIMIT_EXCEEDED",
        message: "Maximum number of webhooks exceeded.",
      },
    });

    // The data source is the developer's choice and it moved; the tunnel's
    // trouble belongs in the header, where every tunnel failure is read.
    expect(await switchToSandbox()).toEqual({ success: true });
    expect(await getDataSource()).toBe("real");

    expect(getTunnelState().webhookId).toBeNull();
    expect(getTunnelState().webhookError).toMatch(
      /^PayPal would not register this tunnel's webhook: .*WEBHOOK_NUMBER_LIMIT_EXCEEDED/,
    );
  });

  it("boundary: leaves a registration the active profile already holds alone", async () => {
    // Registered online, then a trip to the emulator, which deletes nothing.
    // Coming back has nothing to move, so it asks PayPal nothing.
    stubWebhookApi();
    expect((await startTunnel()).webhookId).toBe("WH-TUNNEL-1");
    await loadMockData();
    forbidNetwork();

    expect(await switchToSandbox()).toEqual({ success: true });

    expect(getRegisteredTunnelWebhook()).toEqual({
      id: "WH-TUNNEL-1",
      profileId: TEST_PROFILE_ID,
    });
    expect(getTunnelState().webhookError).toBeNull();
  });

  it("releases an endpoint another profile's app still holds as its owner, then registers under the active one", async () => {
    await setStoredProfiles([
      testProfile({ id: "profile-a", clientId: "client-a" }),
      testProfile({ id: "profile-b", clientId: "client-b" }),
    ]);
    await setConfig(ACTIVE_PROFILE_KEY, "profile-a");
    stubWebhookApi();
    expect((await startTunnel()).webhookId).toBe("WH-TUNNEL-1");
    expect(getRegisteredTunnelWebhook()?.profileId).toBe("profile-a");

    // Offline, switching to B can send no delete (only the emulator would
    // answer), so A's endpoint stays registered and routed to A.
    await loadMockData();
    forbidNetwork();
    expect(await switchCredentialProfile("profile-b")).toEqual({
      success: true,
      profileId: "profile-b",
    });
    expect(getRegisteredTunnelWebhook()).toEqual({
      id: "WH-TUNNEL-1",
      profileId: "profile-a",
    });

    const calls = stubWebhookApi({ createdId: "WH-TUNNEL-B" });
    try {
      expect(await switchToSandbox()).toEqual({ success: true });
    } finally {
      await setConfig(ACTIVE_PROFILE_KEY, TEST_PROFILE_ID);
    }

    // Deleted with A's token, the only one that can, and only then created
    // with B's: one endpoint on the tunnel URL at a time.
    const webhookCalls = calls
      .filter((call) => call.url.includes("/v1/notifications/webhooks"))
      .map(
        (call) =>
          `${call.method} ${call.url.split("/v1/")[1]} ${call.headers.Authorization}`,
      );
    expect(webhookCalls).toEqual([
      "DELETE notifications/webhooks/WH-TUNNEL-1 Bearer AT-client-a",
      "POST notifications/webhooks Bearer AT-client-b",
    ]);
    expect(getRegisteredTunnelWebhook()).toEqual({
      id: "WH-TUNNEL-B",
      profileId: "profile-b",
    });
    expect(getTunnelState().webhookError).toBeNull();
  });

  it.each([
    ["syncAll", () => syncAll("manual")],
    ["syncDataType", () => syncDataType("plans", "manual")],
  ] as const)(
    "registers the tunnel's webhook when %s pulls real data from the emulator",
    async (_name, sync) => {
      // The header's sync button, the command palette and the MCP `sync`
      // tool all leave offline this way, not through switchToSandbox.
      await startTunnelOffline();
      const calls = stubWebhookApi();

      expect((await sync()).success).toBe(true);

      expect(await getDataSource()).toBe("real");
      expect(creates(calls)).toHaveLength(1);
      expect(getRegisteredTunnelWebhook()).toEqual({
        id: "WH-TUNNEL-1",
        profileId: TEST_PROFILE_ID,
      });
      expect(getTunnelState().webhookError).toBeNull();
    },
  );

  it("boundary: a sync that is already online does not re-ask PayPal about a refused registration", async () => {
    stubWebhookApi({ refusal: { name: "WEBHOOK_NUMBER_LIMIT_EXCEEDED" } });
    const refused = (await startTunnel()).webhookError;
    expect(refused).toMatch(/WEBHOOK_NUMBER_LIMIT_EXCEEDED/);
    const calls = stubWebhookApi();

    expect((await syncAll("manual")).success).toBe(true);

    // Every run, auto syncs included, would otherwise add a token, a list
    // and a create to PayPal's count for an answer the header already shows.
    expect(creates(calls)).toEqual([]);
    expect(getTunnelState()).toMatchObject({
      webhookId: null,
      webhookError: refused,
    });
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

    await syncDataType("plans", "manual");

    expect(await getConfig("active_credential_profile", "")).toBe(
      TEST_PROFILE_ID,
    );
    expect((await getSyncedPlans()).map((p) => p.id)).toEqual(["P-SYNCED-1"]);
  });
});

// ─── #334: one sync at a time, honest history, quiet runs, resume ────────────

/** Every run in the sandbox profile's history, newest first. */
async function sandboxRuns(): Promise<SyncRun[]> {
  return withDbEnv({ sandbox: TEST_PROFILE_ID }, () => getSyncRuns(100));
}

/**
 * PayPal answering every sync route, with the token exchange held until the
 * returned `release` is called: the window in which a second call arrives
 * while the first is still running. `broken` as in {@link stubPayPal}.
 */
function stubPayPalHeld(broken?: string): {
  release: () => void;
  calls: string[];
} {
  const gate = Promise.withResolvers<void>();
  const calls: string[] = [];
  recordFetch(async (call) => {
    calls.push(call.url);
    if (call.url.includes("/v1/oauth2/token")) {
      await gate.promise;
      return json(200, { access_token: "A21AA-token", expires_in: 0 });
    }
    if (broken && call.url.includes(broken)) {
      return json(500, { name: "INTERNAL_SERVICE_ERROR" });
    }
    if (call.url.includes("/v1/reporting/transactions")) {
      return json(200, TRANSACTION_PAGE);
    }
    if (call.url.includes("/v1/notifications/webhooks-events")) {
      return json(200, EVENT_PAGE);
    }
    if (call.url.includes("/v1/notifications/webhooks")) {
      return json(200, ENDPOINT_PAGE);
    }
    if (call.url.includes("/v1/billing/plans")) return json(200, PLAN_PAGE);
    throw new Error(`no stubbed answer for ${call.url}`);
  });
  return { release: gate.resolve, calls };
}

/** How many token exchanges a recorded run made: one per started sync. */
function tokenExchanges(calls: readonly string[]): number {
  return calls.filter((url) => url.includes("/v1/oauth2/token")).length;
}

/**
 * A frozen `Date` an hour in the past, for a test about when a queued run's
 * history row starts. Only `Date` is faked, so nothing else changes pace, and
 * an hour back keeps these rows older than every other test's, which read the
 * history newest first. `moveOn` steps it a minute forward; `ranHere` picks
 * out the rows stamped inside that minute.
 */
function pastClock(): {
  moveOn: () => void;
  ranHere: (run: SyncRun) => boolean;
} {
  const start = Date.now() - 60 * 60_000;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  return {
    moveOn: () => vi.setSystemTime(start + 60_000),
    ranHere: (run) => Date.parse(run.startedAt) <= start + 60_000,
  };
}

describe("one sync per sandbox app at a time (#334)", () => {
  it("a second full sync joins the running one and says so", async () => {
    const { release, calls } = stubPayPalHeld();
    const before = (await sandboxRuns()).length;

    const first = syncAll("manual");
    const second = syncAll("manual");
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(a.joined).toBeUndefined();
    expect(b).toEqual({ ...a, joined: true });
    // One run, not two: one token exchange and one history row.
    expect(tokenExchanges(calls)).toBe(1);
    expect((await sandboxRuns()).length).toBe(before + 1);
  });

  it("a type sync joins a running full sync, which covers it", async () => {
    const { release, calls } = stubPayPalHeld();

    const full = syncAll("manual");
    const plans = syncDataType("plans", "manual");
    release();

    expect((await plans).joined).toBe(true);
    expect((await full).success).toBe(true);
    expect(tokenExchanges(calls)).toBe(1);
  });

  it("boundary: a full sync while one type runs waits for it, then runs its own", async () => {
    // Joining would hand back a plans-only result as if everything synced,
    // and refusing would blame the developer's click on a run they may never
    // have started (a returning tab's automatic sync).
    const { release, calls } = stubPayPalHeld();
    const before = (await sandboxRuns()).length;
    const clock = pastClock();

    const plans = syncDataType("plans", "auto");
    const full = syncAll("manual");
    // Once the plans run is at PayPal the full sync has arrived and is
    // waiting; a stamp taken on arrival would read a minute early.
    await vi.waitFor(() => expect(tokenExchanges(calls)).toBe(1));
    clock.moveOn();
    release();
    const [a, b] = await Promise.all([plans, full]);

    expect(a).toEqual({ success: true, counts: { plans: 1 } });
    expect(b.success).toBe(true);
    expect(b.joined).toBeUndefined();
    expect(b.counts).toMatchObject({ plans: 1, webhook_endpoints: 1 });
    // Two runs, one after the other: two token exchanges, two history rows.
    expect(tokenExchanges(calls)).toBe(2);
    expect((await sandboxRuns()).length).toBe(before + 2);
    // The full sync's row starts where its wait ended, so Sync History's
    // Duration is its run alone. A missing row parses to NaN and fails.
    const runs = (await sandboxRuns()).filter(clock.ranHere);
    expect(
      Date.parse(runs.find((r) => r.trigger === "manual")?.startedAt ?? ""),
    ).toBeGreaterThanOrEqual(
      Date.parse(runs.find((r) => r.trigger === "auto")?.finishedAt ?? ""),
    );
  });

  it("boundary: a different type while one runs waits for it, then runs its own", async () => {
    const { release, calls } = stubPayPalHeld();
    const clock = pastClock();

    const plans = syncDataType("plans", "manual");
    const endpoints = syncDataType("webhook_endpoints", "manual");
    await vi.waitFor(() => expect(tokenExchanges(calls)).toBe(1));
    clock.moveOn();
    release();

    expect(await plans).toEqual({ success: true, counts: { plans: 1 } });
    expect(await endpoints).toEqual({
      success: true,
      counts: { webhook_endpoints: 1 },
    });
    expect(tokenExchanges(calls)).toBe(2);
    const runs = (await sandboxRuns()).filter(clock.ranHere);
    expect(
      Date.parse(
        runs.find((r) => "webhook_endpoints" in r.counts)?.startedAt ?? "",
      ),
    ).toBeGreaterThanOrEqual(
      Date.parse(runs.find((r) => "plans" in r.counts)?.finishedAt ?? ""),
    );
  });

  it("starts the waiting run even when the one it waited for failed", async () => {
    const { release } = stubPayPalHeld("/v1/billing/plans");

    const plans = syncDataType("plans", "manual");
    const endpoints = syncDataType("webhook_endpoints", "manual");
    release();

    expect((await plans).success).toBe(false);
    expect(await endpoints).toEqual({
      success: true,
      counts: { webhook_endpoints: 1 },
    });
  });

  it("frees the slot when a run fails, so the next one starts", async () => {
    stubPayPal("/v1/billing/plans");
    expect((await syncDataType("plans", "manual")).success).toBe(false);

    stubPayPal();
    const next = await syncDataType("plans", "manual");
    expect(next).toEqual({ success: true, counts: { plans: 1 } });
  });
});

describe("the run history (#334)", () => {
  it("keeps two runs started in the same millisecond as two rows", async () => {
    // The id was `run-${Date.now()}` into an INSERT OR REPLACE, so the
    // second run overwrote the first and the history lost one.
    stubPayPal();
    vi.spyOn(Date, "now").mockReturnValue(1_790_000_000_000);
    const before = await sandboxRuns();

    await syncDataType("plans", "manual");
    await syncDataType("webhook_endpoints", "manual");

    const after = await sandboxRuns();
    expect(after.length).toBe(before.length + 2);
    const added = after.filter((run) => !before.some((b) => b.id === run.id));
    expect(new Set(added.map((run) => run.id)).size).toBe(2);
  });

  it.each([
    ["manual", "manual"],
    ["auto", "auto"],
    // A stale bundle or a hand-made POST: recorded as the trigger every run
    // had before the column existed, never stored verbatim.
    ["bogus", "manual"],
  ] as const)("records trigger %s as %s", async (sent, recorded) => {
    stubPayPal();

    await syncAll(sent as Parameters<typeof syncAll>[0]);

    expect((await lastSandboxRun())?.trigger).toBe(recorded);
  });
});

describe("a run that changed nothing (#334)", () => {
  /** REFRESH_UI broadcasts emitted while `run` runs. */
  async function broadcastsDuring(run: () => Promise<unknown>) {
    let count = 0;
    const onRefresh = () => {
      count += 1;
    };
    eventBus.on(REFRESH_UI, onRefresh);
    try {
      await run();
    } finally {
      eventBus.off(REFRESH_UI, onRefresh);
    }
    return count;
  }

  /** The revalidations made while `run` runs: what re-renders the acting tab. */
  async function revalidatedDuring(run: () => Promise<unknown>) {
    vi.mocked(revalidatePath).mockClear();
    await run();
    return vi.mocked(revalidatePath).mock.calls;
  }

  it("broadcasts exactly once when a full sync changed rows", async () => {
    stubPayPal();
    await withDbEnv({ sandbox: TEST_PROFILE_ID }, () => replacePlans([]));

    expect(await broadcastsDuring(() => syncAll("manual"))).toBe(1);
  });

  it("does not broadcast when PayPal's answer matches what is stored", async () => {
    stubPayPal();
    await syncAll("manual");

    // The same answer again: every tab would re-render for nothing.
    expect(await broadcastsDuring(() => syncAll("manual"))).toBe(0);
    expect(await broadcastsDuring(() => syncDataType("plans", "manual"))).toBe(
      0,
    );
  });

  it("broadcasts once for a type sync whose rows changed", async () => {
    stubPayPal();
    await syncAll("manual");
    await withDbEnv({ sandbox: TEST_PROFILE_ID }, () =>
      replaceWebhookEndpoints([]),
    );

    expect(
      await broadcastsDuring(() => syncDataType("webhook_endpoints", "manual")),
    ).toBe(1);
  });

  it("boundary: a count-only webhook_events sync never broadcasts", async () => {
    // It stores no rows, so nothing any page renders can have changed.
    stubPayPal();

    expect(
      await broadcastsDuring(() => syncDataType("webhook_events", "manual")),
    ).toBe(0);
  });

  it("still re-renders the tab a manual sync was pressed from", async () => {
    // Nothing at PayPal changed, but the run is new in Sync History, and the
    // page it was pressed from has to show it without a reload.
    stubPayPal();
    await syncAll("manual");

    expect(await revalidatedDuring(() => syncAll("manual"))).toEqual([
      ["/dashboard", "layout"],
    ]);
    expect(
      await revalidatedDuring(() => syncDataType("plans", "manual")),
    ).toEqual([["/dashboard/subscriptions"], ["/dashboard"]]);
    // Boundary: a count-only type changes no row any page lists, so the run
    // row is all it has to show.
    expect(
      await revalidatedDuring(() => syncDataType("webhook_events", "manual")),
    ).toEqual([["/dashboard/logs"]]);
  });

  it("boundary: an automatic run that changed nothing re-renders nothing", async () => {
    // Nobody pressed anything, so no tab is waiting on it.
    stubPayPal();
    await syncAll("manual");

    expect(
      await revalidatedDuring(() => syncDataType("plans", "auto")),
    ).toEqual([]);
  });
});

describe("syncDueOnResume (#334)", () => {
  const MINUTE = 60_000;

  /** Stamp a type as synced `ago` ms before now, in the sandbox file. */
  async function syncedAgo(type: SyncDataType, ago: number): Promise<void> {
    await withDbEnv({ sandbox: TEST_PROFILE_ID }, async () => {
      const db = await getDb();
      await db.execute({
        sql: `INSERT OR REPLACE INTO sync_meta (data_type, last_synced, record_count)
              VALUES (?, ?, 1)`,
        args: [type, new Date(Date.now() - ago).toISOString()],
      });
    });
  }

  async function sandboxMeta(type: SyncDataType): Promise<string | null> {
    const meta = await withDbEnv({ sandbox: TEST_PROFILE_ID }, () =>
      getAllSyncMeta(),
    );
    return meta.find((m) => m.dataType === type)?.lastSynced ?? null;
  }

  beforeEach(async () => {
    vi.stubEnv("PAYPAL_EMULATOR_RESUME_SYNC_DUE_MS", String(5 * MINUTE));
    for (const type of SYNC_DATA_TYPES) await syncedAgo(type, 10 * MINUTE);
  });

  it("syncs the overdue plans and endpoints, and never transactions", async () => {
    const calls = recordFetchAll();

    const result = await syncDueOnResume();

    expect(result).toEqual({
      success: true,
      synced: ["plans", "webhook_endpoints"],
    });
    // Transactions are three hours behind at PayPal whatever PayPal Emulator does,
    // and the deliveries count would be a PayPal call caused by a poll.
    expect(calls.some((url) => url.includes("/v1/reporting/"))).toBe(false);
    expect(calls.some((url) => url.includes("webhooks-events"))).toBe(false);
    const added = (await sandboxRuns()).slice(0, 2);
    expect(added.map((run) => run.trigger)).toEqual(["auto", "auto"]);
    expect(added.map((run) => run.counts)).toEqual(
      expect.arrayContaining([{ plans: 1 }, { webhook_endpoints: 1 }]),
    );
  });

  it("boundary: a type synced less than the due time ago is left alone", async () => {
    await syncedAgo("plans", 5 * MINUTE - 1000);
    await syncedAgo("webhook_endpoints", MINUTE);
    forbidNetwork();

    expect(await syncDueOnResume()).toEqual({ success: true, synced: [] });
  });

  it("boundary: a type that never synced is not due", async () => {
    // Fetching data for the first time is the developer's call.
    await withDbEnv({ sandbox: TEST_PROFILE_ID }, async () => {
      const db = await getDb();
      await db.execute(
        `DELETE FROM sync_meta WHERE data_type IN ('plans', 'webhook_endpoints')`,
      );
    });
    forbidNetwork();

    expect(await syncDueOnResume()).toEqual({ success: true, synced: [] });
  });

  it("syncs a type once when a second tab comes back after the first", async () => {
    stubPayPal();
    expect((await syncDueOnResume()).synced).toHaveLength(2);

    // The second tab's copy of the status still says overdue; the server's
    // does not, so it does nothing.
    forbidNetwork();
    expect(await syncDueOnResume()).toEqual({ success: true, synced: [] });
  });

  it("two tabs coming back together fetch each type once", async () => {
    const { release, calls } = stubPayPalHeld();

    const first = syncDueOnResume();
    const second = syncDueOnResume();
    release();
    await Promise.all([first, second]);

    const fetched = (fragment: string) =>
      calls.filter(
        (url) => url.includes(fragment) && !url.includes("webhooks-events"),
      ).length;
    expect(fetched("/v1/billing/plans")).toBe(1);
    expect(fetched("/v1/notifications/webhooks")).toBe(1);
  });

  /**
   * A tab coming back while a manual full sync is still running. The full
   * sync is held at its token exchange and let go only once the resume has
   * read the clock to decide what is due, so the resume finds it running and
   * joins it rather than finding everything already fresh.
   */
  async function resumeDuringFullSync(broken?: string) {
    const { release, calls } = stubPayPalHeld(broken);
    const runs = (await sandboxRuns()).length;
    const full = syncAll("manual");
    await vi.waitFor(() => expect(tokenExchanges(calls)).toBe(1));
    const now = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => {
      release();
      return now();
    });
    const resume = await syncDueOnResume();
    await full;
    return {
      resume,
      tokens: tokenExchanges(calls),
      runs: (await sandboxRuns()).length - runs,
    };
  }

  it("a tab coming back during a full sync joins it and starts nothing more", async () => {
    const { resume, tokens, runs } = await resumeDuringFullSync();

    // Plans joined the full sync; endpoints were fresh by the time the
    // resume looked at them again, so no second run of its own.
    expect(resume).toEqual({ success: true, synced: ["plans"] });
    expect(tokens).toBe(1);
    expect(runs).toBe(1);
  });

  it("boundary: a joined full sync that lost the type reports it as failed, not synced", async () => {
    const { resume, tokens } = await resumeDuringFullSync("/v1/billing/plans");

    expect(resume.synced).toEqual([]);
    expect(resume.failures?.map((f) => f.type)).toEqual(["plans"]);
    expect(resume.success).toBe(false);
    expect(tokens).toBe(1);
  });

  it.each([
    [
      "the emulator is answering by choice",
      async () => {
        await setDataSource("mock");
      },
    ],
    [
      "PAYPAL_EMULATOR_OFFLINE=1 pins the emulator",
      async () => {
        vi.stubEnv("PAYPAL_EMULATOR_OFFLINE", "1");
      },
    ],
    [
      "no sandbox profile is stored",
      async () => {
        await clearStoredProfiles();
      },
    ],
  ])("makes no PayPal call when %s", async (_name, arrange) => {
    await arrange();
    forbidNetwork();
    const runs = (await sandboxRuns()).length;

    expect(await syncDueOnResume()).toEqual({ success: true, synced: [] });
    expect((await sandboxRuns()).length).toBe(runs);
  });

  it.each([
    [
      "PayPal Emulator switched to the emulator",
      async () => {
        await setDataSource("mock");
      },
    ],
    [
      "another sandbox app became the active one",
      async () => {
        await setStoredProfiles([
          testProfile(),
          testProfile({ id: "second-sandbox", label: "Second sandbox" }),
        ]);
        await setConfig(ACTIVE_PROFILE_KEY, "second-sandbox");
      },
    ],
  ])(
    "boundary: runs nothing when %s while it waited for another run",
    async (_name, move) => {
      // getPayPalToken and getApiBase resolve the active app and mode when
      // they are called, so a resume that pinned its file before the wait
      // wrote the new app's (or the samples') plans into this app's file.
      const { release, calls } = stubPayPalHeld();
      const runs = (await sandboxRuns()).length;
      const plansSince = await sandboxMeta("plans");
      const reads = vi.mocked(dueResumeTypes).mock.calls.length;

      const endpoints = syncDataType("webhook_endpoints", "manual");
      await vi.waitFor(() => expect(tokenExchanges(calls)).toBe(1));
      const resume = syncDueOnResume();
      // Plans is due and waits behind the endpoints run, which is held.
      await vi.waitFor(() =>
        expect(vi.mocked(dueResumeTypes).mock.calls.length).toBe(reads + 1),
      );
      await move();
      release();
      await endpoints;

      expect(await resume).toEqual({ success: true, synced: [] });
      expect(await sandboxMeta("plans")).toBe(plansSince);
      const added = (await sandboxRuns()).slice(
        0,
        (await sandboxRuns()).length - runs,
      );
      expect(added.map((run) => run.trigger)).toEqual(["manual"]);
      await setConfig(ACTIVE_PROFILE_KEY, TEST_PROFILE_ID);
    },
  );

  it("does not move PayPal Emulator off the emulator", async () => {
    await setDataSource("mock");
    forbidNetwork();

    await syncDueOnResume();

    expect(await getDataSource()).toBe("mock");
  });

  it("a failed automatic sync keeps the rows, is recorded as automatic, and leaves the type stale", async () => {
    stubPayPal();
    await syncDataType("plans", "manual");
    await syncedAgo("plans", 10 * MINUTE);
    const staleSince = await sandboxMeta("plans");
    stubPayPal("/v1/billing/plans");

    const result = await syncDueOnResume();

    expect(result.synced).toEqual(["webhook_endpoints"]);
    expect(result.failures?.map((f) => f.type)).toEqual(["plans"]);
    const plans = await withDbEnv({ sandbox: TEST_PROFILE_ID }, () =>
      getSyncedPlans(),
    );
    expect(plans.map((p) => p.id)).toEqual(["P-SYNCED-1"]);
    expect(await sandboxMeta("plans")).toBe(staleSince);
    const failed = (await sandboxRuns()).find(
      (run) => !run.success && run.counts.plans === 0,
    );
    expect(failed?.trigger).toBe("auto");
    // Nothing to put back: an automatic sync never flipped the source.
    expect(await getDataSource()).toBe("real");
  });

  /** PayPal answering everything, with every URL it was asked recorded. */
  function recordFetchAll(): string[] {
    const urls: string[] = [];
    recordFetch((call) => {
      urls.push(call.url);
      if (call.url.includes("/v1/oauth2/token")) {
        return json(200, { access_token: "A21AA-token", expires_in: 0 });
      }
      if (call.url.includes("/v1/notifications/webhooks")) {
        return json(200, ENDPOINT_PAGE);
      }
      if (call.url.includes("/v1/billing/plans")) return json(200, PLAN_PAGE);
      throw new Error(`no stubbed answer for ${call.url}`);
    });
    return urls;
  }
});

describe("a failure on PayPal's side is flagged for the status page (#1033)", () => {
  it("flags a partial run whose lost type PayPal answered with a 500", async () => {
    stubPayPal("/v1/billing/plans");

    const result = await syncAll("auto");

    expect(result.success).toBe(true);
    expect(result.failures?.map((f) => f.type)).toEqual(["plans"]);
    expect(result.paypalSideFailure).toBe(true);
  });

  it("flags a run that lost every type to 5xx answers", async () => {
    stubPayPal("/v1/");

    const result = await syncAll("auto");

    expect(result.success).toBe(false);
    expect(result.paypalSideFailure).toBe(true);
  });

  it("flags a run whose token exchange PayPal never answered", async () => {
    // Every call fails at the transport, the token exchange first: a
    // timeout or a refused connection reaches the client the same way, as a
    // PayPalApiError with no status.
    recordFetch(() => {
      throw new TypeError("fetch failed");
    });

    const result = await syncAll("auto");

    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
    expect(result.paypalSideFailure).toBe(true);
  });

  it("flags a type sync PayPal answered with a 502", async () => {
    recordFetch((call) => {
      if (call.url.includes("/v1/oauth2/token")) {
        return json(200, { access_token: "A21AA-token", expires_in: 0 });
      }
      return json(502, { name: "BAD_GATEWAY" });
    });

    const result = await syncDataType("plans", "manual");

    expect(result.success).toBe(false);
    expect(result.paypalSideFailure).toBe(true);
  });

  it("boundary: the Transaction Search 403 is the app's setting, not an outage", async () => {
    recordFetch((call) => {
      const target = call.url;
      if (target.includes("/v1/oauth2/token")) {
        return json(200, { access_token: "A21AA-token", expires_in: 0 });
      }
      if (target.includes("/v1/reporting/transactions")) {
        return json(403, { name: "NOT_AUTHORIZED" });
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

    const result = await syncAll("auto");

    expect(result.failures?.map((f) => f.type)).toEqual(["transactions"]);
    expect(result.failures?.[0]?.error).toContain(
      "PayPal refused Transaction Search for this app (403)",
    );
    expect(result).not.toHaveProperty("paypalSideFailure");
  });

  it("boundary: a clean run carries no flag", async () => {
    stubPayPal();

    const result = await syncAll("auto");

    expect(result).toEqual({ success: true, counts: expect.any(Object) });
  });
});
