import { describe, expect, it, vi } from "vitest";
import type * as ActivityModule from "@/lib/activity";
import type * as PayPalModule from "@/lib/paypal";
import type * as SyncStoreModule from "@/lib/sync-store";
import { GET as activityGet } from "@/app/api/paypal-emulator/activity/route";
import { GET as searchGet } from "@/app/api/paypal-emulator/search/route";
import { loopbackRequest } from "../support/loopback-request";

/**
 * `api/paypal-emulator/activity` and `api/paypal-emulator/search` answering a broken store with
 * `500 { name: "PAYPAL_EMULATOR_STORE_UNAVAILABLE", message }` instead of the 200-empty
 * body they used to return (#182).
 *
 * A 200 `{ items: [], unseen: 0 }` is indistinguishable from a fresh install,
 * so the rail drew "No recent activity." over a locked or corrupt SQLite file
 * and the ⌘K palette offered an empty index — the two readings a developer
 * must never be given silently.
 *
 * Asserted here rather than in e2e/paypal-emulator-routes.spec.ts, which the issue
 * suggested: lib/db.ts caches ONE open connection per environment on
 * globalThis (`__paypalEmulatorDbs`), so a data dir made read-only — or a database
 * file replaced — after the server has booted is still read through the live
 * handle and never throws. Forcing a real store failure against a running
 * `next start` would need a new fault-injection seam reachable over HTTP,
 * which is a production surface this repo deliberately does not have. A
 * mocked store that throws asks the same question of the same handler.
 */

/**
 * What a data dir PayPal Emulator cannot open reports, verbatim from libsql, and the
 * reader that reports it. `vi.hoisted` because the mock factories below are
 * lifted above every import — a plain const would not exist yet.
 */
const hoisted = vi.hoisted(() => {
  const cantOpen = "SQLITE_CANTOPEN: unable to open database file";
  return {
    cantOpen,
    boom: () => {
      throw new Error(cantOpen);
    },
  };
});

vi.mock("@/lib/activity", async (importOriginal) => ({
  ...(await importOriginal<typeof ActivityModule>()),
  getActivityItems: hoisted.boom,
  getUnseenActivityCount: hoisted.boom,
}));

// The search route catches per source, so every source has to fail for the
// outer refusal to be the answer — that is precisely the "store is gone" case.
vi.mock("@/lib/paypal", async (importOriginal) => ({
  ...(await importOriginal<typeof PayPalModule>()),
  listWebhookEvents: hoisted.boom,
}));

vi.mock("@/lib/sync-store", async (importOriginal) => ({
  ...(await importOriginal<typeof SyncStoreModule>()),
  hasSyncedTransactions: hoisted.boom,
  hasSubscribers: hoisted.boom,
}));

describe("store-unavailable envelope", () => {
  it("activity answers 500 PAYPAL_EMULATOR_STORE_UNAVAILABLE with the failure in the message", async () => {
    const res = await activityGet(
      loopbackRequest("/api/paypal-emulator/activity"),
    );

    expect(res.status).toBe(500);
    const body = (await res.json()) as { name: string; message: string };
    expect(body.name).toBe("PAYPAL_EMULATOR_STORE_UNAVAILABLE");
    // The developer needs the underlying reason, not just "unavailable".
    expect(body.message).toContain(hoisted.cantOpen);
    // The shape the sidebar used to consume must be gone, or a client that
    // reads `items` before checking `res.ok` would render an empty feed.
    expect(body).not.toHaveProperty("items");
  });

  it("search answers 500 PAYPAL_EMULATOR_STORE_UNAVAILABLE rather than an empty index", async () => {
    const res = await searchGet(loopbackRequest("/api/paypal-emulator/search"));

    expect(res.status).toBe(500);
    const body = (await res.json()) as { name: string; message: string };
    expect(body.name).toBe("PAYPAL_EMULATOR_STORE_UNAVAILABLE");
    expect(body.message).toContain(hoisted.cantOpen);
    // Not an array: the palette's old fallback was a 200 `[]`.
    expect(Array.isArray(body)).toBe(false);
  });
});
