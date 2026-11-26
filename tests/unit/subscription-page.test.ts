/**
 * The subscription page's readers (#1218), offline: the subscriber lookup,
 * the lifecycle timeline, the transactions and the Resource JSON.
 *
 * The Resource JSON tab promises the body "as your app receives it", so the
 * test that matters most here asks the recording proxy for the same
 * subscription and compares. `fetch` is stubbed only to hand each request to
 * the REAL route that would have answered it (the proxy, then the emulator
 * route it forwards to), the harness tests/unit/emulator-journeys.test.ts
 * uses, so what the app receives is produced by the whole chain.
 *
 * Real SQLite in a temp dir, the real offline seed, nothing else mocked.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { at } from "../support/at";
import { SAMPLE_EVENTS, SAMPLE_SUBSCRIBERS } from "@/lib/sample-ids";
import { WEBHOOK_EVENTS } from "@/types";
import type { Subscriber } from "@/types";
import type * as PaypalModule from "@/lib/paypal";
import type * as ResourceModule from "@/lib/subscription-resource";
import type * as ResourceJsonModule from "@/lib/resource-json";
import type * as SyncStoreModule from "@/lib/sync-store";
import type * as WebhookStoreModule from "@/lib/webhook-store";

tempDataDir("subscription-page", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let paypal: typeof PaypalModule;
let resource: typeof ResourceModule;
let reads: typeof ResourceJsonModule;
let store: typeof SyncStoreModule;
let webhooks: typeof WebhookStoreModule;
let bearer: string;

/** The base the app dials: PayPal Emulator's recording proxy. */
const PROXY_BASE = "http://127.0.0.1:2999/api/paypal";

type RouteHandler = (req: Request) => Promise<Response>;

beforeAll(async () => {
  // Deferred so PAYPAL_EMULATOR_DATA_DIR is set before any of these first
  // reads it, the pattern tests/support/temp-data-dir.ts documents.
  paypal = await import("@/lib/paypal");
  resource = await import("@/lib/subscription-resource");
  reads = await import("@/lib/resource-json");
  store = await import("@/lib/sync-store");
  webhooks = await import("@/lib/webhook-store");
  const { issueToken } = await import("@/lib/emulator/auth");
  bearer = `Bearer ${issueToken().accessToken}`;
  const { seedOfflineData } = await import("@/lib/emulator/seed");
  await seedOfflineData("manual");

  const { getApiBase } = await import("@/lib/env");
  const proxy = await import("@/app/api/paypal/[...path]/route");
  const emulator = await import("@/app/api/mock/[...path]/route");
  const served: { base: string; get: RouteHandler }[] = [
    { base: PROXY_BASE, get: proxy.GET },
    { base: await getApiBase(), get: emulator.GET },
  ];
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = input instanceof Request ? input.url : String(input);
      const handler = served.find((entry) =>
        url.startsWith(`${entry.base}/`),
      )?.get;
      if (!handler || (init.method ?? "GET").toUpperCase() !== "GET") {
        throw new Error(`Nothing in this suite answers ${url}`);
      }
      // A real fetch sends the Host its URL names, and both routes refuse a
      // request without a loopback one (#944).
      const headers = new Headers(init.headers);
      headers.set("host", new URL(url).host);
      return handler(new Request(url, { method: "GET", headers }));
    },
  );
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function subscriber(id: string, overrides: Partial<Subscriber> = {}) {
  const row: Subscriber = {
    id,
    planId: "P-BASE",
    planName: "Base",
    email: `${id.toLowerCase()}@example.com`,
    status: "ACTIVE",
    nextBillingDate: "2026-04-01",
    price: { amount: 29, currency: "USD" },
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
  return store.upsertSubscriber(row).then(() => row);
}

/** Store one delivery, as the emulator does when it fires an event. */
function deliver(
  id: string,
  type: string,
  resourceBody: Record<string, unknown>,
  receivedAt: string,
) {
  return webhooks.addEvent({
    id,
    type,
    receivedAt,
    headers: {},
    rawBody: JSON.stringify({
      id: `WH-${id}`,
      event_type: type,
      resource: resourceBody,
    }),
    forwarded: false,
    attempts: [],
    verification: "verified",
  });
}

/** A PAYMENT.SALE.COMPLETED for `subscriptionId`, as a v1 sale. */
function sale(id: string, subscriptionId: string, at: string) {
  return deliver(
    `RCV-${id}`,
    WEBHOOK_EVENTS.SALE_COMPLETED,
    {
      id,
      billing_agreement_id: subscriptionId,
      amount: { total: "29.00", currency: "USD" },
      create_time: at,
    },
    at,
  );
}

describe("getSubscriber", () => {
  it("reads a stored subscriber by its subscription id", async () => {
    const chen = await paypal.getSubscriber(SAMPLE_SUBSCRIBERS.chen);
    expect(chen?.id).toBe(SAMPLE_SUBSCRIBERS.chen);
    expect(chen?.status).toBe("ACTIVE");
  });

  it("answers null for an id no subscriber has", async () => {
    expect(await paypal.getSubscriber("I-NOT-A-SUBSCRIPTION")).toBeNull();
  });
});

describe("getSubscriptionTimeline", () => {
  it("merges the creation with the deliveries about it, newest first, each linking to its delivery", async () => {
    const chen = await paypal.getSubscriber(SAMPLE_SUBSCRIBERS.chen);
    if (!chen) throw new Error("the seed holds no Sarah Chen subscription");
    const { events, deliveries } = await paypal.getSubscriptionTimeline(chen);

    const activated = events.find((e) =>
      e.detail?.startsWith(WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED),
    );
    expect(activated).toMatchObject({
      label: "Subscription activated",
      type: "webhook",
      href: `/dashboard/webhooks?event=${SAMPLE_EVENTS.subscriptionActivated}`,
    });
    expect(
      events.some((e) => e.detail?.startsWith(WEBHOOK_EVENTS.SALE_COMPLETED)),
    ).toBe(true);
    expect(at(events, events.length - 1)).toMatchObject({
      label: "Subscription created",
      timestamp: chen.createdAt,
    });
    const times = events.map((e) => Date.parse(e.timestamp));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(deliveries.read).toBe(events.length - 1);
    expect(deliveries.total).toBe(deliveries.read);
  });

  it("puts a refund that names only its sale on that sale's subscription", async () => {
    // PAYMENT.SALE.REFUNDED carries no billing_agreement_id: the only id it
    // names is the sale it reversed (app/docs/subscriptions/page.mdx).
    const mine = await subscriber("I-REFUND-MINE");
    const other = await subscriber("I-REFUND-OTHER");
    await sale("SALE-MINE-1", mine.id, "2026-02-01T00:00:00.000Z");
    await sale("SALE-OTHER-1", other.id, "2026-02-01T00:00:01.000Z");
    await deliver(
      "RCV-REFUND-MINE",
      WEBHOOK_EVENTS.SALE_REFUNDED,
      {
        id: "REFUND-MINE-1",
        sale_id: "SALE-MINE-1",
        amount: { total: "29.00", currency: "USD" },
      },
      "2026-02-02T00:00:00.000Z",
    );

    const refundsOn = async (sub: Subscriber) =>
      (await paypal.getSubscriptionTimeline(sub)).events.filter((e) =>
        e.detail?.startsWith(WEBHOOK_EVENTS.SALE_REFUNDED),
      );
    expect(await refundsOn(mine)).toEqual([
      expect.objectContaining({
        label: "Payment refunded",
        href: "/dashboard/webhooks?event=RCV-REFUND-MINE",
      }),
    ]);
    expect(await refundsOn(other)).toEqual([]);
  });

  it("holds only the creation for a subscription nothing was delivered about", async () => {
    const quiet = await subscriber("I-NO-DELIVERIES");
    const { events, deliveries } = await paypal.getSubscriptionTimeline(quiet);
    expect(events.map((e) => e.label)).toEqual(["Subscription created"]);
    expect(deliveries).toEqual({ read: 0, total: 0 });
  });
});

describe("getSubscriptionTransactions", () => {
  it("lists each sale with gross, fee and net, and a refunded sale as REFUNDED", async () => {
    const sub = await subscriber("I-LEDGER");
    await sale("SALE-LEDGER-1", sub.id, "2026-03-01T00:00:00.000Z");
    await sale("SALE-LEDGER-2", sub.id, "2026-04-01T00:00:00.000Z");
    await deliver(
      "RCV-REFUND-LEDGER",
      WEBHOOK_EVENTS.SALE_REFUNDED,
      {
        id: "REFUND-LEDGER-1",
        sale_id: "SALE-LEDGER-1",
        amount: { total: "29.00", currency: "USD" },
      },
      "2026-04-02T00:00:00.000Z",
    );

    const { source, rows } = await resource.getSubscriptionTransactions(sub.id);
    expect(source).toEqual({ kind: "emulator" });
    expect(rows.map((r) => [r.id, r.status])).toEqual([
      ["SALE-LEDGER-1", "REFUNDED"],
      ["SALE-LEDGER-2", "COMPLETED"],
    ]);
    const first = at(rows, 0);
    expect(first.gross).toEqual({ amount: 29, currency: "USD" });
    // PayPal's fee is taken out of the gross, and the net is what is left.
    expect(first.fee?.amount).toBeGreaterThan(0);
    expect(first.net?.amount).toBeCloseTo(29 - (first.fee?.amount ?? 0), 2);
  });

  it("lists nothing for a subscription with no sales", async () => {
    const sub = await subscriber("I-NO-SALES");
    expect(await resource.getSubscriptionTransactions(sub.id)).toEqual({
      source: { kind: "emulator" },
      rows: [],
    });
  });
});

describe("the subscription's Resource JSON", () => {
  it("equals the body GET /v1/billing/subscriptions/{id} answers through the proxy", async () => {
    // update_time is the instant of the read, so both reads share a clock.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
    try {
      const answer = await fetch(
        `${PROXY_BASE}/v1/billing/subscriptions/${SAMPLE_SUBSCRIBERS.chen}`,
        { headers: { authorization: bearer } },
      );
      expect(answer.status).toBe(200);
      const received: unknown = await answer.json();

      const json = await reads.getResourceJson(
        reads.RESOURCE_READS.subscription,
        SAMPLE_SUBSCRIBERS.chen,
      );
      expect(json.source).toEqual({ kind: "emulator" });
      expect(JSON.parse(json.text ?? "null")).toEqual(received);
      // Not vacuous: the links the app follows are on the proxy's base.
      expect(json.text).toContain(
        `/api/paypal/v1/billing/subscriptions/${SAMPLE_SUBSCRIBERS.chen}`,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("has no JSON for an id the emulator does not hold", async () => {
    expect(
      await reads.getResourceJson(
        reads.RESOURCE_READS.subscription,
        "I-NOT-A-SUBSCRIPTION",
      ),
    ).toEqual({ source: { kind: "none" }, text: null });
  });
});
