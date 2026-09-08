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

tempDataDir("webhook-events-fallback", {
  environment: null,
  credentials: true,
  noForwardUrl: true,
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// Deferred so tempDataDir() has pointed STUDIO_DATA_DIR at the throwaway
// directory before these modules first read it.
const { listWebhookEvents, listWebhookEventsPage } =
  await import("@/lib/paypal");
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

  it("falls back for the unpaginated reader too, before a first sync", async () => {
    // The state a fresh install with credentials and no sync is in, read
    // through the other entry point: the drawer and the MCP tool call
    // `listWebhookEvents`, and it applies the same precedence at a
    // different call site. Both were changed by #305's move of the sample
    // catalog behind a function call, so both are held here.
    await setDataSource("real");

    const events = await listWebhookEvents(2);

    expect(events.map((e) => e.id)).toEqual(
      samples.slice(0, 2).map((e) => e.id),
    );
  });
});
