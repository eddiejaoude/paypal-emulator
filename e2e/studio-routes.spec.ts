import { test, expect } from "./support/coverage-fixture";
import { authed, MOCK } from "./support/api";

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
 */

interface ActivityItem {
  id: string;
  label: string;
  sub: string;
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

test.describe("/api/studio/activity", () => {
  test("reports the capture that just happened, newest first", async ({
    request,
  }) => {
    const before = await request.get("/api/studio/activity");
    expect(before.status()).toBe(200);
    const baseline = (await before.json()) as ActivityItem[];

    // Make something happen, then insist the feed knows about it. A feed that
    // only ever returns the seed would pass a "shape" assertion.
    const create = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "77.11" } }],
      },
    });
    const { id: orderId } = (await create.json()) as { id: string };
    await request.get(`${MOCK}/approve?token=${orderId}`);
    const capture = await request.post(
      `${MOCK}/v2/checkout/orders/${orderId}/capture`,
      { headers: await authed(request) },
    );
    expect(capture.status()).toBe(201);

    await expect
      .poll(
        async () => {
          const res = await request.get("/api/studio/activity");
          const items = (await res.json()) as ActivityItem[];
          return items.some((i) => JSON.stringify(i).includes(orderId));
        },
        { timeout: 10_000 },
      )
      .toBe(true);

    const after = (await (
      await request.get("/api/studio/activity")
    ).json()) as ActivityItem[];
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
});

test.describe("/api/studio/search", () => {
  test("indexes the sample data with hrefs the dashboard can follow", async ({
    request,
  }) => {
    const res = await request.get("/api/studio/search");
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

test.describe("/api/studio/sync-status", () => {
  test("reports offline mode, the window, and no credentials", async ({
    request,
  }) => {
    const res = await request.get("/api/studio/sync-status");
    expect(res.status()).toBe(200);
    const status = (await res.json()) as {
      meta: Array<{ dataType: string; lastSynced: string | null }>;
      globalStatus: string;
      syncDays: number;
      mode: string;
      hasCredentials: boolean;
      clientIdFingerprint: string | null;
    };

    expect(status.mode).toBe("offline");
    expect(status.hasCredentials).toBe(false);
    // No credentials means no fingerprint to compare — a placeholder string
    // here would let the setup wizard claim a match that never happened.
    expect(status.clientIdFingerprint).toBeNull();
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
});

test.describe("/api/studio/stream", () => {
  test("streams an event-stream that opens immediately and is cancellable", async ({
    page,
  }) => {
    // Read the stream from a real tab, as the dashboard does, but assert the
    // route's own contract: the headers a proxy must not buffer, and the
    // opening frame Studio writes before any event exists. (The push-on-
    // delivery half rides the same in-process bus the receive route emits on;
    // it is not asserted here — reading a pushed frame from a tab proved
    // flaky against a production build, and a flaky test is worse than an
    // honest gap. See the PR notes.)
    await page.goto("/dashboard");
    const opened = await page.evaluate(async () => {
      const res = await fetch("/api/studio/stream");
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
    expect(opened.chunk).toContain(": connected");
  });
});

test.describe("/api/health/forward-target", () => {
  test("says not-configured, with no bypass, when STUDIO_FORWARD_URL is empty", async ({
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
