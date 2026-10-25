/**
 * findSubscriberPage: the Subscriptions list page a link to one subscriber
 * opens (#586).
 *
 * The page it names has to be the page listSubscribersPage actually puts the
 * row on, or the link lands on a page without its row, which is the bug. The
 * case that can drift is a created_at tie: the list breaks it by id, so the
 * position count must break it the same way. Real SQLite, nothing mocked.
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as PaypalModule from "@/lib/paypal";
import type * as SyncStoreModule from "@/lib/sync-store";
import type { Subscriber } from "@/types";
import { mockSubscribers } from "@/lib/mock";

tempDataDir("subscriber-page", { environment: "offline", credentials: false });
let paypal: typeof PaypalModule;
let store: typeof SyncStoreModule;

// Deferred so PAYPAL_EMULATOR_DATA_DIR is set before the store first reads it, the
// pattern every store test here follows (tests/support/temp-data-dir.ts).
beforeAll(async () => {
  store = await import("@/lib/sync-store");
  paypal = await import("@/lib/paypal");
});

beforeEach(async () => {
  await store.resetAllPayPalEmulatorData();
});

function subscriber(id: string, createdAt: string): Subscriber {
  return {
    id,
    planId: "P-BASE",
    planName: "Base",
    email: `${id.toLowerCase()}@example.com`,
    status: "ACTIVE",
    nextBillingDate: "2026-03-01",
    price: { amount: 29, currency: "USD" },
    createdAt,
  };
}

describe("findSubscriberPage", () => {
  it("names the page the list shows each stored row on, created_at ties included", async () => {
    const PAGE_SIZE = 2;
    // Three rows share one instant, so only the id tie break orders them,
    // and the page boundary falls inside the tie.
    for (const row of [
      subscriber("I-NEWEST", "2026-03-01T00:00:00.000Z"),
      subscriber("I-TIE-A", "2026-02-01T00:00:00.000Z"),
      subscriber("I-TIE-C", "2026-02-01T00:00:00.000Z"),
      subscriber("I-TIE-B", "2026-02-01T00:00:00.000Z"),
      subscriber("I-OLDEST", "2026-01-01T00:00:00.000Z"),
    ]) {
      await store.upsertSubscriber(row);
    }

    const { total } = await paypal.listSubscribersPage(1, PAGE_SIZE);
    const lastPage = Math.ceil(total / PAGE_SIZE);
    for (let page = 1; page <= lastPage; page += 1) {
      const { subscribers } = await paypal.listSubscribersPage(page, PAGE_SIZE);
      for (const row of subscribers) {
        expect(
          await paypal.findSubscriberPage(row.id, PAGE_SIZE),
          `page for ${row.id}`,
        ).toBe(page);
      }
    }
    expect(await paypal.findSubscriberPage("I-NOT-STORED", PAGE_SIZE)).toBe(
      null,
    );
  });

  it("finds a sample on its page only while the samples are what the list shows", async () => {
    const PAGE_SIZE = 2;
    const last = mockSubscribers.length - 1;
    const sample = mockSubscribers[last];
    if (!sample) throw new Error("the sample set has no subscribers");

    // Nothing stored and offline: the list pages through the samples.
    const { subscribers } = await paypal.listSubscribersPage(
      Math.floor(last / PAGE_SIZE) + 1,
      PAGE_SIZE,
    );
    expect(subscribers.map((s) => s.id)).toContain(sample.id);
    expect(await paypal.findSubscriberPage(sample.id, PAGE_SIZE)).toBe(
      Math.floor(last / PAGE_SIZE) + 1,
    );

    // One stored row replaces the samples, so the sample is on no page.
    await store.upsertSubscriber(
      subscriber("I-STORED", "2026-03-01T00:00:00.000Z"),
    );
    expect(await paypal.findSubscriberPage(sample.id, PAGE_SIZE)).toBe(null);
  });
});
