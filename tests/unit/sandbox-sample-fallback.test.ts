/**
 * What the dashboard reads while the API target is PayPal's sandbox and that
 * app's database is still empty.
 *
 * The bug this pins: "I added a new PayPal sandbox app, switched to it, and
 * Payments, Customers and Activity still show data. Should they not be
 * empty?" They were not. Every reader in `lib/paypal.ts` asked one question,
 * "has this data type ever been synced into the current environment's
 * database", and a new profile gets its own empty `sandbox.<id>.db`
 * (lib/db.ts). The answer was no, so `lib/mock.ts` answered instead, and its
 * rows rendered while PayPal Emulator was authenticating as that sandbox app against
 * api-m.sandbox.paypal.com. A developer cannot tell those apart from their own
 * account's data.
 *
 * Samples belong to the LOCAL EMULATOR, where they are the dataset: the seed
 * writes them into `offline.db` and the fallback covers only the instant
 * before it has run. tests/unit/paypal-read-model.test.ts holds that side,
 * which is why this file exists separately: the mode is per data directory,
 * so one file cannot be in both.
 *
 * The first two groups read through a store with nothing in it. "Empty" is
 * their whole assertion, and the sample set is non-empty by construction
 * (asserted below), so a regression that restores the fallback fails every
 * one of them. The search index group is different: it seeds the rows it
 * asserts (an observed order, a synced row, a stored subscriber), because the
 * claim there is that the index lists what the store holds, not only that it
 * lists no samples.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import { PAYMENT_SOURCES } from "@/types";
import type { Order, PaymentTransaction, Subscriber } from "@/types";
import type { SearchItem } from "@/app/api/paypal-emulator/search/route";
import { subscriberHref } from "@/lib/subscriber-href";

tempDataDir("sandbox-sample-fallback", {
  environment: "sandbox",
  credentials: true,
});

// Deferred, as every store-touching spec here is: the temp data directory has
// to be in the environment before lib/db first reads it.
const {
  getCustomer,
  getDashboardStats,
  listCustomersPage,
  listPayments,
  listPaymentsWithTimelinePage,
  listPlans,
  listSubscribers,
  listWebhookEndpoints,
  listWebhookEvents,
} = await import("@/lib/paypal");
const { getMode } = await import("@/lib/env");
const { emptySyncedDataHint } = await import("@/lib/sync-status");
const {
  insertPayment,
  replacePayments,
  resetAllPayPalEmulatorData,
  setSyncMeta,
  upsertSubscriber,
} = await import("@/lib/sync-store");
const { GET: searchGet } =
  await import("@/app/api/paypal-emulator/search/route");
const { SYNC_SANDBOX_ACTION } = await import("@/lib/mode-copy");
const mock = await import("@/lib/mock");

describe("an unsynced sandbox app", () => {
  it("is the mode these cases claim to be in", async () => {
    // Without this the file could pass by silently running as the emulator,
    // where empty results would prove the opposite of what is intended.
    expect(await getMode()).toBe("sandbox");
    // And the sample set has to be non-empty, or "empty" proves nothing.
    expect(mock.mockPayments.length).toBeGreaterThan(0);
    expect(mock.mockSubscribers.length).toBeGreaterThan(0);
    expect(mock.mockPlans.length).toBeGreaterThan(0);
    expect(mock.mockWebhookEndpoints.length).toBeGreaterThan(0);
  });

  it("shows no payments, customers or subscribers", async () => {
    expect(await listPayments()).toEqual([]);
    expect(await listCustomersPage(1, 50)).toEqual({ customers: [], total: 0 });
    expect(await listSubscribers()).toEqual([]);
    // The paged reader is a separate branch, and it is the one the Payments
    // page actually calls.
    expect(await listPaymentsWithTimelinePage(1, 50)).toEqual({
      payments: [],
      total: 0,
    });
  });

  it("resolves no customer for an address only the sample set knows", async () => {
    const sampled = mock.mockPayments[0]?.customer;
    expect(sampled).toBeTruthy();
    expect(await getCustomer(sampled ?? "")).toBeNull();
  });

  it("shows no plans, endpoints or webhook deliveries", async () => {
    expect(await listPlans()).toEqual([]);
    expect(await listWebhookEndpoints()).toEqual([]);
    expect(await listWebhookEvents()).toEqual([]);
  });

  it("reports zero money rather than the sample figures", async () => {
    const stats = await getDashboardStats();

    // The sample headline is a five-figure revenue; zero is the only honest
    // answer over an empty store.
    expect(stats.revenue).toEqual([]);
    expect(stats.completedPayments).toBe(0);
    expect(stats.activeSubscriptions).toBe(0);
    expect(stats.revenue).not.toEqual(mock.mockStats.revenue);
    // Webhook health is measured from PayPal Emulator's own deliveries in every mode,
    // so it stays a real verdict over an empty window rather than a sample.
    expect(stats.webhookAcceptance).toEqual({
      rate: null,
      answered: 0,
      noAnswer: 0,
    });
  });
});

describe("why an empty page is empty", () => {
  it("names the type that has not synced, not the whole app", async () => {
    // "Nothing has been synced into this sandbox app" is false the moment
    // another type lands, which a partial sync run does routinely: that
    // wording on the dashboard strip is what got reported as wrong.
    await setSyncMeta("plans", 3);

    const hint = await emptySyncedDataHint("transactions");

    expect(hint).toContain("No sync has stored transactions");
    expect(hint).toContain(SYNC_SANDBOX_ACTION);
    expect(hint).not.toMatch(/nothing has been synced/i);
  });

  it("distinguishes a sync that returned nothing from never having synced", async () => {
    // The state behind "I completed a purchase, API Requests shows the calls,
    // and every other page is empty". `sync_meta` stamps `last_synced` even
    // for a zero-row result, so nothing downstream can tell the two apart
    // without saying so here.
    await setSyncMeta("transactions", 0);

    const hint = await emptySyncedDataHint("transactions");

    expect(hint).toContain("The last sync finished at");
    expect(hint).toContain("returned nothing");
    // Both PayPal causes are named, because both are outside PayPal Emulator.
    expect(hint).toContain("Transaction Search");
    expect(hint).toContain("reporting API");
    // The proxy used to be ruled OUT here ("recorded on API Requests, and
    // reaches this page through a sync or a forwarded webhook, not by being
    // proxied"). That stopped being true when the proxy started storing the
    // order it saw (#326): the row is on the page immediately, marked as an
    // observation, and out of the money figures until PayPal reports it.
    // The hint has to say so, or it sends a developer looking for a sync
    // that will not produce the row for another three hours.
    expect(hint).toContain("recording proxy");
    expect(hint).toContain("observed");
    expect(hint).not.toMatch(/not by being proxied/i);
  });

  it("says nothing once the type has rows, whatever the page is filtering", async () => {
    await setSyncMeta("transactions", 12);

    expect(await emptySyncedDataHint("transactions")).toBeNull();
  });

  it("keeps the transactions detail out of another type's hint", async () => {
    // Plans are not Transaction Search, so the Transaction Search sentence
    // would be a wrong instruction rather than a helpful one.
    await setSyncMeta("plans", 0);

    const hint = await emptySyncedDataHint("plans");

    expect(hint).toContain("returned nothing");
    expect(hint).not.toContain("Transaction Search");
  });
});

/**
 * The Cmd+K index (app/api/paypal-emulator/search/route.ts) reads through the same
 * rule as the pages above (#1061). It used to ask only "has this type
 * synced", so an unsynced sandbox app was indexed as the sample set: an order
 * the recording proxy observed was on the Payments list and missing from the
 * palette, which offered the sample payments and subscribers instead.
 */
describe("the search index on an unsynced sandbox app", () => {
  /** One fetch of the index, as the palette makes it on open. */
  async function searchIndex(): Promise<SearchItem[]> {
    const res = await searchGet(loopbackRequest("/api/paypal-emulator/search"));
    expect(res.status).toBe(200);
    return (await res.json()) as SearchItem[];
  }

  const paymentIds = (items: SearchItem[]) =>
    items
      .filter((item) => item.type === "order" || item.type === "transaction")
      .map((item) => item.id);
  const subscriberIds = (items: SearchItem[]) =>
    items.filter((item) => item.type === "subscriber").map((item) => item.id);

  beforeEach(async () => {
    // The cases above leave sync stamps behind, and any stamp at all would
    // turn "never synced" into "synced and empty", passing for the wrong
    // reason. Every table is cleared so each case states its own rows:
    // subscribers have no per-table clear, so this is the reset Settings runs.
    await resetAllPayPalEmulatorData();
  });

  it("indexes the order the proxy observed and no sample payment or subscriber", async () => {
    const observed: Order = {
      kind: "order",
      id: "ORD-OBSERVED-1",
      status: "COMPLETED",
      intent: "CAPTURE",
      amount: 25,
      currency: "USD",
      customer: "observed.buyer@example.com",
      createdAt: "2026-03-01T00:00:00.000Z",
    };
    await insertPayment(observed, "proxy");

    const items = await searchIndex();

    // The Payments page reads the paged reader, a separate branch from the
    // one the route calls, and #1061 was the two disagreeing.
    expect(paymentIds(items)).toEqual(["ORD-OBSERVED-1"]);
    expect(
      (await listPaymentsWithTimelinePage(1, 50)).payments.map((p) => p.id),
    ).toEqual(["ORD-OBSERVED-1"]);
    expect(subscriberIds(items)).toEqual([]);
  });

  it("indexes no payments or subscribers while the store is empty", async () => {
    // The empty end of the same rule: nothing stored is nothing indexed, not
    // the sample set standing in for it.
    const items = await searchIndex();

    const sampleIds = new Set([
      ...mock.mockPayments.map((p) => p.id),
      ...mock.mockSubscribers.map((s) => s.id),
    ]);
    expect(items.filter((item) => sampleIds.has(item.id))).toEqual([]);
    expect(paymentIds(items)).toEqual([]);
    expect(subscriberIds(items)).toEqual([]);
  });

  it("indexes a stored subscriber before any sync", async () => {
    // The positive half of the subscriber source: without it every `[]`
    // above would also pass for a reader that threw, since the route turns a
    // failing source into an empty one. A webhook stores a subscriber
    // without any sync having run.
    const stored: Subscriber = {
      id: "I-STORED-1",
      planId: "P-STORED",
      planName: "Stored plan",
      email: "stored.subscriber@example.com",
      status: "ACTIVE",
      nextBillingDate: "2026-04-01",
      price: { amount: 29, currency: "USD" },
      createdAt: "2026-03-01T00:00:00.000Z",
    };
    await upsertSubscriber(stored);

    const items = await searchIndex();

    expect(items.filter((item) => item.type === "subscriber")).toEqual([
      {
        type: "subscriber",
        id: "I-STORED-1",
        label: "stored.subscriber@example.com",
        sub: "Stored plan · ACTIVE",
        href: subscriberHref("I-STORED-1"),
      },
    ]);
  });

  it("indexes the synced rows once the first transactions sync has run", async () => {
    const synced: PaymentTransaction = {
      kind: "transaction",
      id: "ROW-SYNCED-1",
      transactionId: "TXN-SYNCED-1",
      status: "COMPLETED",
      amount: 10,
      currency: "USD",
      customer: "synced.buyer@example.com",
      createdAt: "2026-03-02T00:00:00.000Z",
    };
    await replacePayments([synced], "reporting", PAYMENT_SOURCES);
    await setSyncMeta("transactions", 1);

    const items = await searchIndex();

    expect(paymentIds(items)).toEqual(["ROW-SYNCED-1"]);
    expect(items.find((item) => item.id === "ROW-SYNCED-1")?.label).toBe(
      "TXN-SYNCED-1",
    );
  });
});
