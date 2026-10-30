/**
 * The object pages' Resource JSON, Logs and Events readers (#1223), offline.
 *
 * The Resource JSON tab promises the body "as your app receives it", so each
 * kind the issue names (order, capture, invoice, payout) asks the recording
 * proxy for the same resource and compares. `fetch` is stubbed only to hand
 * each request to the REAL route that would have answered it (the proxy,
 * then the emulator route it forwards to), the harness
 * tests/unit/subscription-page.test.ts uses, so what the app receives is
 * produced by the whole chain.
 *
 * Real SQLite in a temp dir, the real offline seed, nothing else mocked.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import {
  SAMPLE_CAPTURES,
  SAMPLE_INVOICES,
  SAMPLE_ORDERS,
  SAMPLE_PAYOUT_BATCHES,
} from "@/lib/sample-ids";
import { WEBHOOK_EVENTS } from "@/types";
import type * as ApiLogStoreModule from "@/lib/api-log-store";
import type * as PaypalModule from "@/lib/paypal";
import type * as ResourceJsonModule from "@/lib/resource-json";
import type * as WebhookStoreModule from "@/lib/webhook-store";

tempDataDir("resource-json", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let logs: typeof ApiLogStoreModule;
let paypal: typeof PaypalModule;
let reads: typeof ResourceJsonModule;
let webhooks: typeof WebhookStoreModule;
let bearer: string;
let catalogIds: Set<string>;

/** The base the app dials: PayPal Emulator's recording proxy. */
const PROXY_BASE = "http://127.0.0.1:2999/api/paypal";

type RouteHandler = (req: Request) => Promise<Response>;

beforeAll(async () => {
  // Deferred so PAYPAL_EMULATOR_DATA_DIR is set before any of these first
  // reads it, the pattern tests/support/temp-data-dir.ts documents.
  logs = await import("@/lib/api-log-store");
  paypal = await import("@/lib/paypal");
  reads = await import("@/lib/resource-json");
  webhooks = await import("@/lib/webhook-store");
  const { CATALOG_INDEX } = await import("@/lib/explorer/catalog");
  catalogIds = new Set(CATALOG_INDEX.operations.map((op) => op.id));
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

/**
 * A body without its `debug_id`s. The emulator mints a fresh one on every
 * answer, as PayPal does for every call, so two reads of one payout item's
 * error never share it; everything else in the body must match.
 */
function withoutDebugIds(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDebugIds);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "debug_id")
        .map(([key, inner]) => [key, withoutDebugIds(inner)]),
    );
  }
  return value;
}

describe("Resource JSON, offline", () => {
  const cases = [
    ["order", SAMPLE_ORDERS.chenCaptured],
    ["capture", SAMPLE_CAPTURES.chenCaptured],
    ["invoice", SAMPLE_INVOICES.paid],
    ["payout", SAMPLE_PAYOUT_BATCHES.success],
  ] as const;

  for (const [name, id] of cases) {
    it(`a seeded ${name} equals the body its GET answers through the proxy`, async () => {
      const read = reads.RESOURCE_READS[name];
      // Any time the answer stamps is the instant of the read, so both
      // reads share a clock.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
      try {
        const answer = await fetch(`${PROXY_BASE}${read.path(id)}`, {
          headers: { authorization: bearer },
        });
        expect(answer.status).toBe(200);
        const received: unknown = await answer.json();

        const json = await reads.getResourceJson(read, id);
        expect(json.source).toEqual({ kind: "emulator" });
        expect(withoutDebugIds(JSON.parse(json.text ?? "null"))).toEqual(
          withoutDebugIds(received),
        );
        // Not vacuous: the links the app follows are on the proxy's base.
        expect(json.text).toContain(`/api/paypal${read.path(id)}`);
      } finally {
        vi.useRealTimers();
      }
    });
  }

  it("has no JSON for an id the emulator does not hold", async () => {
    for (const read of Object.values(reads.RESOURCE_READS)) {
      expect(await reads.getResourceJson(read, "NO-SUCH-ID")).toEqual({
        source: { kind: "none" },
        text: null,
      });
    }
  });

  it("names each read by an operation the API Explorer can open", () => {
    for (const read of Object.values(reads.RESOURCE_READS)) {
      expect(catalogIds, read.operation).toContain(read.operation);
    }
  });
});

describe("transactionRead", () => {
  it("reads a reporting row as the resource its event code names", () => {
    expect(reads.transactionRead("T0006")).toBe(reads.RESOURCE_READS.capture);
    expect(reads.transactionRead("T1107")).toBe(reads.RESOURCE_READS.refund);
    expect(reads.transactionRead("T1300")).toBe(
      reads.RESOURCE_READS.authorization,
    );
    // A reversal other than a refund has no Payments API read of its own;
    // its transaction id is the capture it reversed.
    expect(reads.transactionRead("T1106")).toBe(reads.RESOURCE_READS.capture);
    expect(reads.transactionRead(undefined)).toBe(reads.RESOURCE_READS.capture);
  });
});

/** Store one delivery, as the emulator does when it fires an event. */
function deliver(
  id: string,
  type: string,
  resource: object,
  receivedAt = "2026-06-01T12:00:00.000Z",
) {
  return webhooks.addEvent({
    id,
    type,
    receivedAt,
    headers: {},
    rawBody: JSON.stringify({ id: `WH-${id}`, event_type: type, resource }),
    forwarded: false,
    attempts: [],
    verification: "verified",
  });
}

describe("Events", () => {
  beforeAll(async () => {
    // The seed sends the sample captured order's PAYMENT.CAPTURE.COMPLETED
    // (lib/sample-events.ts); this is the CHECKOUT.ORDER.APPROVED the
    // emulator sends when its buyer approves, in the wire shape it sends.
    const { buildOrder } = await import("@/lib/emulator/wire");
    await deliver(
      "EV-APPROVED-CHEN",
      WEBHOOK_EVENTS.ORDER_APPROVED,
      buildOrder({
        id: SAMPLE_ORDERS.chenCaptured,
        status: "APPROVED",
        intent: "CAPTURE",
        amount: 149.99,
        currency: "USD",
        createTime: "2020-01-01T00:00:00.000Z",
      }),
      "2020-01-01T00:00:00.000Z",
    );
  });

  it("lists a captured order's approval and capture deliveries", async () => {
    const { deliveries, total } = await paypal.getDeliveriesNaming(
      [SAMPLE_ORDERS.chenCaptured],
      50,
    );
    expect(deliveries.map((d) => d.type)).toEqual([
      // Newest first, the order the tab lists in.
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      WEBHOOK_EVENTS.ORDER_APPROVED,
    ]);
    expect(total).toBe(2);
  });

  it("bounds the list and keeps the whole count", async () => {
    const { deliveries, total } = await paypal.getDeliveriesNaming(
      [SAMPLE_ORDERS.chenCaptured],
      1,
    );
    expect(deliveries).toHaveLength(1);
    expect(total).toBe(2);
  });

  it("finds a payout batch's deliveries by the batch id in their body", async () => {
    const batchId = "PAYOUT-EVENTS-1";
    await deliver("PAYOUT-EV-BATCH", WEBHOOK_EVENTS.PAYOUTSBATCH_SUCCESS, {
      payout_batch_id: batchId,
      batch_status: "SUCCESS",
    });
    await deliver("PAYOUT-EV-ITEM", WEBHOOK_EVENTS.PAYOUTS_ITEM_SUCCEEDED, {
      payout_item_id: `${batchId}-1`,
      payout_batch_id: batchId,
    });
    // Another batch, and a delivery of another kind whose body happens to
    // carry the same key: neither is this batch's.
    await deliver("PAYOUT-EV-OTHER", WEBHOOK_EVENTS.PAYOUTSBATCH_SUCCESS, {
      payout_batch_id: "PAYOUT-EVENTS-2",
    });
    await deliver("PAYOUT-EV-NOT", WEBHOOK_EVENTS.CAPTURE_COMPLETED, {
      id: "CAP-X",
      payout_batch_id: batchId,
    });

    const { deliveries, total } = await paypal.getPayoutDeliveries(batchId, 50);
    expect(deliveries.map((d) => d.id).sort()).toEqual([
      "PAYOUT-EV-BATCH",
      "PAYOUT-EV-ITEM",
    ]);
    expect(total).toBe(2);
  });
});

describe("Logs across several resources", () => {
  it("lists and counts each call once, matched by id and kind", async () => {
    const call = (id: string, path: string, body: unknown) =>
      logs.addApiLog({
        id,
        method: "GET",
        path,
        status: 200,
        durationMs: 5,
        target: "emulator",
        requestHeaders: {},
        requestBody: "",
        responseBody: JSON.stringify(body),
        createdAt: `2026-06-0${id.slice(-1)}T00:00:00.000Z`,
      });
    await call("req-multi-1", "/v2/checkout/orders/ORD-MULTI1", {
      id: "ORD-MULTI1",
    });
    await call("req-multi-2", "/v1/billing/subscriptions/I-MULTI1", {
      id: "I-MULTI1",
    });
    // Names the subscription in its path and nothing else here.
    await call(
      "req-multi-3",
      "/v1/billing/subscriptions/I-MULTI1/transactions",
      {},
    );
    // The same id string as an order, but as a subscription it is not one
    // of the refs: an id is only unique within a kind.
    await call("req-multi-4", "/v1/billing/subscriptions/ORD-MULTI1", {});

    const { calls, total } = await logs.getApiLogSummariesForResources(
      [
        { id: "ORD-MULTI1", kind: "order" },
        { id: "I-MULTI1", kind: "subscription" },
      ],
      2,
    );
    expect(total).toBe(3);
    expect(calls.map((c) => c.id)).toEqual(["req-multi-3", "req-multi-2"]);
    expect(await logs.getApiLogSummariesForResources([], 5)).toEqual({
      calls: [],
      total: 0,
    });
  });
});
