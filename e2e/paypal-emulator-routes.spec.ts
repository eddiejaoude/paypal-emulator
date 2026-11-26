import { test, expect } from "./support/coverage-fixture";
import { capturedOrder } from "./support/api";

/**
 * The internal endpoints the dashboard chrome lives on (#73 §2.5). Every one
 * of them was smoke-only or untested, and each drives something the developer
 * reads as fact: the activity feed, the ⌘K index, the sync chip, the SSE
 * refresh, and the forward-target verdict in the header — a wrong answer
 * there hides every dropped webhook.
 *
 * Asserted at request level, which is where these are actually consumed
 * (setInterval / fetch), not through a component that could be showing a
 * cached render.
 *
 * @route /api/paypal-emulator/activity
 * @route /api/paypal-emulator/search
 * @route /api/paypal-emulator/sync-status
 * @route /api/paypal-emulator/stream
 * @route /api/health/forward-target
 */

interface ActivityItem {
  id: string;
  label: string;
  sub: string;
  amount?: { amount: number; currency: string };
  href: string;
  timestamp: string;
}

interface SearchItem {
  type: "order" | "transaction" | "event" | "subscriber";
  id: string;
  label: string;
  sub: string;
  href: string;
}

test.describe("/api/paypal-emulator/activity", () => {
  test("reports the capture that just happened, newest first", async ({
    request,
  }) => {
    const before = await request.get("/api/paypal-emulator/activity");
    expect(before.status()).toBe(200);
    // Since #158 the route answers `{ items, unseen, unseenRequests }`; the
    // feed is `items` and the two numbers badge two nav rows.
    const baseline = ((await before.json()) as { items: ActivityItem[] }).items;

    // Make something happen, then insist the feed knows about it. A feed that
    // only ever returns the seed would pass a "shape" assertion.
    const orderId = await capturedOrder(request, { amount: "77.11" });

    await expect
      .poll(
        async () => {
          const res = await request.get("/api/paypal-emulator/activity");
          const { items } = (await res.json()) as { items: ActivityItem[] };
          return items.some((i) => JSON.stringify(i).includes(orderId));
        },
        { timeout: 10_000 },
      )
      .toBe(true);

    const after = (
      (await (await request.get("/api/paypal-emulator/activity")).json()) as {
        items: ActivityItem[];
      }
    ).items;
    expect(after.length).toBeGreaterThanOrEqual(baseline.length);

    // Newest first: the sidebar renders the array in order and its "Xm ago"
    // column is only honest if the route sorted.
    const times = after.map((i) => Date.parse(i.timestamp));
    const sorted = [...times].sort((a, b) => b - a);
    expect(times).toEqual(sorted);
    for (const item of after) {
      expect(item.id).toBeTruthy();
      expect(item.label).toBeTruthy();
      expect(item.href.startsWith("/dashboard/")).toBe(true);
    }
  });

  test("carries a non-USD capture's money with its own currency (#987)", async ({
    request,
  }) => {
    // The sidebar and the Overview panel format `amount` where they draw it,
    // so the answer must carry the currency rather than a string that has
    // already assumed one: a EUR order once read "$31" on both surfaces.
    const orderId = await capturedOrder(request, {
      amount: "31.00",
      currency: "EUR",
    });

    await expect
      .poll(
        async () => {
          const res = await request.get("/api/paypal-emulator/activity");
          const { items } = (await res.json()) as { items: ActivityItem[] };
          // A payment item's label is its PayPal id: the order id here.
          const item = items.find((i) => i.label === orderId);
          return item && { sub: item.sub, amount: item.amount };
        },
        { timeout: 10_000 },
      )
      .toEqual({
        // The Payments list's label (customerLabelFor, #1003): the
        // emulator's buyer has an email and no name.
        sub: "buyer@personal.example.com",
        amount: { amount: 31, currency: "EUR" },
      });
  });

  test("answers the exact feed shape and nothing else", async ({ request }) => {
    // The 200 body is the whole contract now that a failure is a 500
    // `{ name: "PAYPAL_EMULATOR_STORE_UNAVAILABLE", message }` rather than this same
    // shape with empty values (#182): if the items or either count ever came
    // back alongside a `name`, the sidebar could not tell the two apart. The
    // refusal itself is asserted in tests/unit/store-unavailable-routes.test.ts
    // — lib/db.ts caches one open connection per environment, so nothing a
    // spec can do to the data dir makes a BOOTED server's reads throw.
    const res = await request.get("/api/paypal-emulator/activity");
    expect(res.status()).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "items",
      "unseen",
      "unseenRequests",
    ]);
    expect(typeof body.unseen).toBe("number");
    // Both counts travel on this one answer, which is why the rail polls once.
    expect(typeof body.unseenRequests).toBe("number");
  });
});

test.describe("/api/paypal-emulator/search", () => {
  test("indexes the sample data with hrefs the dashboard can follow", async ({
    request,
  }) => {
    const res = await request.get("/api/paypal-emulator/search");
    expect(res.status()).toBe(200);
    const items = (await res.json()) as SearchItem[];
    expect(items.length).toBeGreaterThan(0);

    // Every row must be navigable and honestly typed: the overlay renders
    // `href` straight into a Link, and "order" is reserved for Orders v2
    // resources (Transaction Search rows are "transaction").
    for (const item of items) {
      expect(item.href.startsWith("/dashboard/")).toBe(true);
      expect(["order", "transaction", "event", "subscriber"]).toContain(
        item.type,
      );
      expect(item.label).toBeTruthy();
    }

    // Both halves of the index are present offline: money and events.
    expect(items.some((i) => i.type === "event")).toBe(true);
    expect(
      items.some((i) => i.type === "order" || i.type === "transaction"),
    ).toBe(true);
  });
});

test.describe("/api/paypal-emulator/sync-status", () => {
  test("reports offline mode, the window, and no stored sandbox", async ({
    request,
  }) => {
    const res = await request.get("/api/paypal-emulator/sync-status");
    expect(res.status()).toBe(200);
    const status = (await res.json()) as {
      meta: Array<{ dataType: string; lastSynced: string | null }>;
      globalStatus: string;
      syncDays: number;
      mode: string;
      hasProfiles: boolean;
    };

    expect(status.mode).toBe("offline");
    // This server stores no credential profile, so there is nothing to sync
    // real data with and the chip must not offer it.
    expect(status.hasProfiles).toBe(false);
    // The client-id fingerprint the status used to carry is gone with the
    // probe it fed. Nothing derived from a credential may travel to the
    // browser in its place.
    expect(JSON.stringify(status)).not.toContain("Fingerprint");
    expect(Object.keys(status).sort()).toEqual([
      "globalStatus",
      "hasProfiles",
      "meta",
      "mode",
      // Whether PAYPAL_EMULATOR_OFFLINE=1 pins the target, so the chip can say the
      // switch is unavailable rather than offering a click that refuses
      // (#298). Kept as an exact key set on purpose: it is what caught the
      // field arriving with no spec change.
      "offlinePinned",
      // PayPal refused a reporting read with a scopeless token, so the sync
      // menu offers "Mint a new token" (#1024).
      "reportingScopeRefused",
      // How old plans and webhook endpoints may get before a returning tab
      // re-syncs them, so the chip and the server read one number (#334).
      "resumeDueMs",
      "snapshot",
      "syncDays",
    ]);
    expect(status.syncDays).toBeGreaterThanOrEqual(1);
    expect(status.syncDays).toBeLessThanOrEqual(31);
    expect(["never", "stale", "recent"]).toContain(status.globalStatus);
    expect(status.meta.map((m) => m.dataType).sort()).toEqual([
      "plans",
      "transactions",
      "webhook_endpoints",
      "webhook_events",
    ]);
  });

  test("serves the dashboard rather than the wizard when PAYPAL_EMULATOR_OFFLINE pins it", async ({
    page,
  }) => {
    // The first-run gate wants zero profiles AND no data source chosen AND no
    // offline pin. This server has the first two and PAYPAL_EMULATOR_OFFLINE=1, which
    // is PayPal Emulator's way of saying the choice was made in the environment — so
    // the wizard must not fire.
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(
      page.getByRole("heading", { name: "Add your sandbox" }),
    ).toHaveCount(0);
  });
});

test.describe("/api/paypal-emulator/stream", () => {
  test("streams an event-stream that opens immediately and is cancellable", async ({
    page,
  }) => {
    // Read the stream from a real tab, as the dashboard does, but assert the
    // route's own contract: the headers a proxy must not buffer, and the
    // opening frame PayPal Emulator writes before any event exists. (The push-on-
    // delivery half rides the same in-process bus the receive route emits on;
    // it is not asserted here — reading a pushed frame from a tab proved
    // flaky against a production build, and a flaky test is worse than an
    // honest gap. See the PR notes.)
    await page.goto("/dashboard");
    const opened = await page.evaluate(async () => {
      const res = await fetch("/api/paypal-emulator/stream");
      const body = res.body;
      if (!body) return { status: res.status, headers: {}, chunk: "" };
      const reader = body.getReader();
      const { value } = await reader.read();
      await reader.cancel();
      return {
        status: res.status,
        headers: {
          type: res.headers.get("content-type"),
          cache: res.headers.get("cache-control"),
          buffering: res.headers.get("x-accel-buffering"),
          encoding: res.headers.get("content-encoding"),
        },
        chunk: new TextDecoder().decode(value),
      };
    });

    expect(opened.status).toBe(200);
    expect(opened.headers.type).toContain("text/event-stream");
    // no-transform and X-Accel-Buffering are what stop a proxy from holding
    // frames until the (never-ending) response completes.
    expect(opened.headers.cache).toContain("no-transform");
    expect(opened.headers.buffering).toBe("no");
    // Never compressed, though Chromium offers gzip and Next.js gzips route
    // handler answers from 16.4.6 (#1364): the compression middleware skips
    // a no-transform answer, so each frame leaves as it is written.
    expect(opened.headers.encoding).toBeNull();
    expect(opened.chunk).toContain(": connected");
  });
});

test.describe("/api/health/forward-target", () => {
  test("says not-configured, with no bypass, when no forward target is set", async ({
    request,
  }) => {
    const res = await request.get("/api/health/forward-target");
    expect(res.status()).toBe(200);
    expect(await res.json()).toEqual({
      configured: false,
      url: null,
      host: null,
      // null, not false: "no target" is not the same claim as "target down",
      // and the header chip renders them differently.
      reachable: null,
      unverifiedBypass: false,
    });
  });
});
