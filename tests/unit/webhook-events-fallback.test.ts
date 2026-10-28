/**
 * `listWebhookEventsPage` with nothing stored: which of the three answers the
 * Webhooks page gets.
 *
 * The decision behind every "why am I looking at sample data" report, and it
 * is precedence rather than a lookup: an empty store means the static sample
 * catalog before a sync and in offline mode, and means genuinely empty after
 * a sync while online. Getting that backwards either hides a real empty state
 * behind fixtures or hides the fixtures a fresh install is supposed to
 * demonstrate itself with.
 *
 * Written for the paginated variant specifically, because it is the one the
 * page uses, and because #305 moved the sample catalog behind a function
 * call: the fallback
 * now composes its links when it is asked rather than when the module loads
 * (#286's module-load rule), and this is what says the page still gets them.
 *
 * The store is real and empty on a throwaway data dir. Nothing is mocked:
 * "the store has nothing in it" is the whole precondition, and a stubbed
 * store would be asserting that this file remembers the branch order.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import {
  SAMPLE_EMAILS,
  SAMPLE_ORDERS,
  SAMPLE_SUBSCRIBERS,
} from "@/lib/sample-ids";

tempDataDir("webhook-events-fallback", {
  environment: null,
  credentials: true,
  noForwardUrl: true,
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// Deferred so tempDataDir() has pointed PAYPAL_EMULATOR_DATA_DIR at the throwaway
// directory before these modules first read it.
const {
  getCustomer,
  getCustomerTimeline,
  listWebhookEvents,
  listWebhookEventsPage,
} = await import("@/lib/paypal");
const { mockWebhookEvents } = await import("@/lib/mock");
const { setDataSource } = await import("@/lib/state-store");
const { clearSyncMeta, setSyncMeta } = await import("@/lib/sync-store");

/** The sample catalog, as the fallback composes it. */
const samples = mockWebhookEvents();

beforeEach(async () => {
  await clearSyncMeta();
  await setDataSource("mock");
});

describe("an empty store, before any sync", () => {
  it("answers with the sample catalog, paginated", async () => {
    const page = await listWebhookEventsPage(1, 3);

    expect(page.total).toBe(samples.length);
    expect(page.events).toHaveLength(3);
    expect(page.events.map((e) => e.id)).toEqual(
      samples.slice(0, 3).map((e) => e.id),
    );
  });

  it("keeps the total when the page is past the end", async () => {
    // The boundary a naive slice gets wrong in the other direction: an empty
    // last page with `total: 0` would make the pager disappear mid-browse.
    const page = await listWebhookEventsPage(99, 3);

    expect(page.events).toEqual([]);
    expect(page.total).toBe(samples.length);
  });
});

describe("an empty store, after a sync", () => {
  it("is genuinely empty rather than falling back", async () => {
    // Online and synced: the samples are hidden on purpose, so an empty
    // store is an empty page. This is the precedence the case above is the
    // other side of.
    await setDataSource("real");
    await setSyncMeta("webhook_events", 0);

    expect(await listWebhookEventsPage(1, 3)).toEqual({ events: [], total: 0 });
  });

  it("still falls back offline, even once a sync has happened", async () => {
    // Offline reads a different database, where the seeded samples ARE the
    // data: a sync against the sandbox must not empty the offline page.
    await setSyncMeta("webhook_events", 0);
    await setDataSource("mock");

    const page = await listWebhookEventsPage(1, 3);

    expect(page.total).toBe(samples.length);
  });

  it("is empty for the unpaginated reader on the sandbox target too", async () => {
    // Both entry points have to agree: the drawer and the MCP tool call
    // `listWebhookEvents`, the page calls `listWebhookEventsPage`, and they
    // apply the same precedence at different call sites.
    //
    // This case used to assert the opposite, because the sample catalog used
    // to answer here: credentials stored, nothing synced, and the samples
    // rendered as this PayPal account's deliveries. That is the report
    // "I switched to a new sandbox app and Activity still shows data";
    // samples belong to the emulator, which the case below holds.
    await setDataSource("real");

    expect(await listWebhookEvents(2)).toEqual([]);
  });

  it("still answers the unpaginated reader with samples offline", async () => {
    await setDataSource("mock");

    expect((await listWebhookEvents(2)).map((e) => e.id)).toEqual(
      samples.slice(0, 2).map((e) => e.id),
    );
  });
});

// The customer timeline reads its deliveries by id (#841) and keeps the one
// fallback the page above has, for the same window: the emulator before its
// seed, where the customer itself is read from the samples.
describe("an empty store, on a customer timeline", () => {
  async function sampleCustomer() {
    const customer = await getCustomer(SAMPLE_EMAILS.chen);
    if (!customer) throw new Error("the sample set has no Chen customer");
    return customer;
  }

  it("shows the sample deliveries naming the customer's order and subscription offline before the seed", async () => {
    const expected = samples
      .filter(
        (e) =>
          e.resourceId === SAMPLE_ORDERS.chenCaptured ||
          e.relatedOrderId === SAMPLE_ORDERS.chenCaptured ||
          e.relatedSubscriptionId === SAMPLE_SUBSCRIBERS.chen,
      )
      .map((e) => `webhook-${e.id}`);
    // Without sample deliveries for both ids the case below proves nothing.
    expect(expected.length).toBeGreaterThan(1);

    const { events } = await getCustomerTimeline(await sampleCustomer());

    expect(events.map((e) => e.id)).toEqual(expect.arrayContaining(expected));
  });

  it("shows no delivery at all on the sandbox target, where empty is empty", async () => {
    const customer = await sampleCustomer();
    await setDataSource("real");

    const timeline = await getCustomerTimeline(customer);

    expect(timeline.events.filter((e) => e.kind === "webhook")).toEqual([]);
    expect(timeline.deliveries).toEqual({ read: 0, total: 0 });
  });
});
