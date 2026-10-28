/**
 * A sync and a poll tick write to the profile they were FETCHED for, even
 * when the developer switches profile while PayPal is still answering (#274
 * phase 3).
 *
 * The token and the database file have to come from one snapshot. They used
 * not to: `syncAll` took `getPayPalToken()` for the profile active at that
 * instant and then, seconds later, wrote through `replacePayments` /
 * `setSyncMeta` / `addEventIfNew`, each of which asked `resolveDbEnv()` again
 * AT WRITE TIME. Click Sync, click Use on another profile before the fetch
 * returns, and account A's window was `DELETE FROM synced_transactions` +
 * inserted into `sandbox.B.db`, with `sync_meta` marking B as freshly synced
 * from A's data. In poll mode A's `BILLING.SUBSCRIPTION.*` events and the
 * subscribers derived from them landed in B's file — and subscribers arrive
 * only by webhook, so no re-sync can ever separate them again.
 *
 * The switch here happens INSIDE the answer to a PayPal call, which is the
 * real race made deterministic: by the time the writes run, the active
 * profile is already the other one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SECOND_PROFILE_ID,
  tempDataDir,
  TEST_PROFILE_ID,
} from "../support/temp-data-dir";
import { setStoredProfiles, testProfile } from "../support/credential-profiles";
import { until } from "../support/webhook-ingest-harness";
import type { DbEnv } from "@/lib/state-store";

tempDataDir("sync-env-pinning", {
  environment: null,
  credentials: true,
  profiles: 2,
  noForwardUrl: true,
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The actions refuse a non-local caller (assertLocalRequest, #525), which
// needs a request context to read a Host from: the dashboard's own loopback.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

/** The profile each half starts as, and the one it is switched to mid-flight. */
const FIRST: DbEnv = { sandbox: TEST_PROFILE_ID };
const SECOND: DbEnv = { sandbox: SECOND_PROFILE_ID };

// Deferred so the tempDataDir() above has set PAYPAL_EMULATOR_DATA_DIR before these
// modules first read it. Belt and braces since #285: they resolve the data
// dir per use, so static imports would work too.
const openDb = () => import("@/lib/db");
const openStore = () => import("@/lib/sync-store");
const openWebhookStore = () => import("@/lib/webhook-store");
const openStateStore = () => import("@/lib/state-store");

/** One reporting record, as Transaction Search reports it. */
const TRANSACTION_PAGE = {
  transaction_details: [
    {
      transaction_info: {
        transaction_id: "TXN-FETCHED-AS-FIRST",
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

/** One subscription event, as /v1/notifications/webhooks-events reports it. */
const POLLED_EVENT = {
  id: "EVT-POLLED-AS-FIRST",
  event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
  create_time: new Date().toISOString(),
  resource: {
    id: "I-POLLEDASFIRST",
    status: "ACTIVE",
    plan_id: "P-POLLED",
    subscriber: { email_address: "subscriber@example.com" },
    start_time: new Date().toISOString(),
    // A stated price: with neither a payment nor a synced plan the processor
    // stores no row rather than inventing one (issue #840).
    billing_info: {
      last_payment: { amount: { value: "20.00", currency_code: "EUR" } },
    },
  },
};

/** Make the active profile SECOND, as clicking Use in Settings would. */
async function switchToSecond(): Promise<void> {
  const { ACTIVE_PROFILE_KEY, setConfig } = await openStateStore();
  await setConfig(ACTIVE_PROFILE_KEY, SECOND_PROFILE_ID);
}

/**
 * A `fetch` that answers PayPal's four sync endpoints, and runs `onData`
 * before answering the one named by `switchOn` — the mid-flight switch.
 */
function stubPayPal(switchOn: string, onData: () => Promise<void>): void {
  vi.stubGlobal("fetch", async (url: string | URL): Promise<Response> => {
    const target = String(url);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    if (target.includes("/v1/oauth2/token")) {
      // expires_in 0: never cached, so each half exchanges for itself.
      return json({ access_token: "A21AA", expires_in: 0 });
    }
    if (target.includes(switchOn)) await onData();
    if (target.includes("/v1/reporting/transactions")) {
      return json(TRANSACTION_PAGE);
    }
    if (target.includes("/v1/notifications/webhooks-events")) {
      return json({ events: [POLLED_EVENT] });
    }
    if (target.includes("/v1/notifications/webhooks")) {
      return json({ webhooks: [] });
    }
    if (target.includes("/v1/billing/plans")) {
      return json({ plans: [], total_pages: 1 });
    }
    throw new Error(`no stubbed answer for ${target}`);
  });
}

beforeEach(async () => {
  const { ACTIVE_PROFILE_KEY, setConfig, setDataSource } =
    await openStateStore();
  await setStoredProfiles([
    testProfile({ id: TEST_PROFILE_ID }),
    testProfile({ id: SECOND_PROFILE_ID, label: "Second sandbox" }),
  ]);
  await setConfig(ACTIVE_PROFILE_KEY, TEST_PROFILE_ID);
  await setDataSource("real");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

describe("a profile switch while a sync is in flight", () => {
  it("writes the rows and the sync history to the profile it fetched for", async () => {
    stubPayPal("/v1/reporting/transactions", switchToSecond);
    const { syncAll } = await import("@/app/actions/sync");
    const store = await openStore();
    const { withDbEnv } = await openDb();
    const { activeProfileIdSync } = await openStateStore();

    const result = await syncAll("manual");
    expect(result.success).toBe(true);
    // The switch really happened, and it happened before the writes: without
    // that this case proves nothing.
    expect(activeProfileIdSync()).toBe(SECOND_PROFILE_ID);

    const [first, second] = await Promise.all([
      withDbEnv(FIRST, () => store.getSyncedPayments()),
      withDbEnv(SECOND, () => store.getSyncedPayments()),
    ]);
    // `kind` is the union's discriminant: a stored payment row can also be an
    // Order, which carries no transaction id at all.
    expect(
      first.flatMap((p) => (p.kind === "transaction" ? [p.transactionId] : [])),
    ).toEqual(["TXN-FETCHED-AS-FIRST"]);
    // A row in here would be the unrecoverable case: one account's data in
    // another account's file, indistinguishable from data it synced itself.
    expect(second).toEqual([]);

    // `sync_meta` is the "last synced" the header and the switch gate read.
    // Marked on the profile the run belongs to, or PayPal Emulator tells the developer
    // an account is up to date on the strength of another account's fetch.
    const [firstMeta, secondMeta] = await Promise.all([
      withDbEnv(FIRST, () => store.getAllSyncMeta()),
      withDbEnv(SECOND, () => store.getAllSyncMeta()),
    ]);
    expect(
      firstMeta.find((m) => m.dataType === "transactions")?.lastSynced,
    ).toBeTruthy();
    // A fresh file carries a row per data type with nothing synced yet, so
    // the assertion is on the instant, not on the row's absence.
    expect(
      secondMeta.find((m) => m.dataType === "transactions")?.lastSynced,
    ).toBeNull();
  });

  it("keeps a single-type sync on the same rule", async () => {
    stubPayPal("/v1/reporting/transactions", switchToSecond);
    const { syncDataType } = await import("@/app/actions/sync");
    const store = await openStore();
    const { withDbEnv } = await openDb();

    const result = await syncDataType("transactions", "manual");
    expect(result.success).toBe(true);

    const second = await withDbEnv(SECOND, () => store.getSyncedPayments());
    expect(second).toEqual([]);
    const first = await withDbEnv(FIRST, () => store.getSyncedPayments());
    expect(
      first.flatMap((p) => (p.kind === "transaction" ? [p.transactionId] : [])),
    ).toEqual(["TXN-FETCHED-AS-FIRST"]);
  });
});

describe("a profile switch while a poll tick is in flight", () => {
  afterEach(async () => {
    const { stopPolling } = await import("@/lib/poller");
    stopPolling();
  });

  it("files the event and its subscriber in the profile it polled as", async () => {
    // One tick is all this needs; the interval only decides when a second
    // would come, and the file is stopped before then.
    process.env.PAYPAL_EMULATOR_POLL_INTERVAL_MS = "60000";
    stubPayPal("/v1/notifications/webhooks-events", switchToSecond);
    const { startPolling } = await import("@/lib/poller");
    const { withDbEnv } = await openDb();
    const { getEvents } = await openWebhookStore();
    const store = await openStore();

    const state = await startPolling();
    expect(state.active).toBe(true);

    // The tick is asynchronous; wait for the event to be stored rather than
    // for a timer.
    const stored = await until("the polled event to be stored", async () => {
      const events = await withDbEnv(FIRST, () => getEvents());
      return events.find((e) => e.id === POLLED_EVENT.id);
    });
    expect(stored.verification).toBe("polled");

    // Nothing in the profile the developer switched to. A subscription event
    // filed there would have created a subscriber for an account that never
    // sold anything, and PayPal cannot redeliver it into the right file.
    const switchedTo = await withDbEnv(SECOND, () => getEvents());
    expect(switchedTo).toEqual([]);

    const [firstSubs, secondSubs] = await Promise.all([
      withDbEnv(FIRST, () => store.getSubscribers()),
      withDbEnv(SECOND, () => store.getSubscribers()),
    ]);
    expect(firstSubs.map((s) => s.id)).toEqual(["I-POLLEDASFIRST"]);
    expect(secondSubs).toEqual([]);
  });
});
