/**
 * `findEvents` (lib/webhook-store.ts), the filtered newest-first read behind
 * GET /api/paypal-emulator/webhooks, and the workflow runner's webhook
 * lookup built on it (lib/workflow-webhook.ts), against a real temporary
 * store (#1263, #854).
 *
 * The runner tests in workflow-runner.test.ts stub `findWebhook`, so they
 * cannot see what the store read returns. The oldest-50 scan #854 describes
 * lived exactly there; the last block here runs the runner against the real
 * read with more than 50 earlier deliveries on file.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { at } from "../support/at";
import { tempDataDir } from "../support/temp-data-dir";
import { MOCK_EVENT_ID_PREFIX } from "@/lib/sample-ids";
import type { ReceivedEvent } from "@/lib/webhook-store";
import type {
  OutgoingRequest,
  RunnerPorts,
  SendResult,
} from "@/lib/workflow-runner";
import {
  WORKFLOW_FORMAT,
  WORKFLOW_VERSION,
  type WorkflowDefinition,
} from "@/lib/workflow";

tempDataDir("webhook-find-events", {
  environment: "offline",
  noForwardUrl: true,
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// Deferred so tempDataDir() has pointed PAYPAL_EMULATOR_DATA_DIR at the
// throwaway directory before these modules first read it.
const { addEvent, addEvents, findEvents } = await import("@/lib/webhook-store");
const { findWebhookObservation } = await import("@/lib/workflow-webhook");
const { advanceRun, createRun } = await import("@/lib/workflow-runner");

const CAPTURED = "PAYMENT.CAPTURE.COMPLETED";
const APPROVED = "CHECKOUT.ORDER.APPROVED";

/**
 * One stored delivery. The ids a lookup matches on are read out of the body
 * at insert time (lib/event-mapping), so the body carries them where PayPal
 * puts them rather than the columns being written by hand.
 */
function delivery(
  id: string,
  type: string,
  receivedAt: string,
  resource: Record<string, unknown>,
): ReceivedEvent {
  return {
    id,
    type,
    receivedAt,
    headers: { "paypal-transmission-id": id },
    rawBody: JSON.stringify({ id: `EVT-${id}`, event_type: type, resource }),
    forwarded: true,
    attempts: [
      {
        timestamp: receivedAt,
        targetUrl: "http://127.0.0.1:4000/webhooks",
        status: 200,
        latencyMs: 30,
      },
    ],
    verification: "paypal-emulator-signed",
    origin: "local",
  };
}

/** `count` deliveries of `type` about `orderId`, a minute apart from `from`. */
function history(
  prefix: string,
  type: string,
  orderId: string,
  count: number,
  from = Date.parse("2026-01-01T00:00:00.000Z"),
): ReceivedEvent[] {
  return Array.from({ length: count }, (_, i) =>
    delivery(
      `${prefix}-${String(i).padStart(3, "0")}`,
      type,
      new Date(from + i * 60_000).toISOString(),
      { id: orderId },
    ),
  );
}

/** Store `events` as if PayPal Emulator first saw them at `storedAt`. */
async function storeAt(storedAt: string, events: ReceivedEvent[]) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(storedAt));
  try {
    await addEvents(events);
  } finally {
    vi.useRealTimers();
  }
}

function ids(result: { events: readonly { id: string }[] }): string[] {
  return result.events.map((event) => event.id);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("findEvents", () => {
  beforeAll(async () => {
    // #854's shape: 60 older deliveries of one type for one order, then the
    // new one, plus a delivery of another type about the same order.
    await addEvents([
      ...history("WH-OLD", CAPTURED, "ORD-LONG", 60),
      delivery("WH-NEW", CAPTURED, "2026-06-01T00:00:00.000Z", {
        id: "ORD-LONG",
      }),
      delivery("WH-OTHER-TYPE", APPROVED, "2026-07-01T00:00:00.000Z", {
        id: "ORD-LONG",
      }),
      delivery("WH-RELATED", CAPTURED, "2026-04-01T00:00:00.000Z", {
        id: "CAP-RELATED",
        supplementary_data: { related_ids: { order_id: "ORD-RELATED" } },
      }),
      delivery(
        "WH-SALE",
        "PAYMENT.SALE.COMPLETED",
        "2026-04-02T00:00:00.000Z",
        {
          id: "SALE-1",
          billing_agreement_id: "I-SUBSCRIPTION",
        },
      ),
      delivery(
        `${MOCK_EVENT_ID_PREFIX}FIND`,
        CAPTURED,
        "2026-04-03T00:00:00.000Z",
        {
          id: "ORD-SEEDED",
        },
      ),
    ]);
  });

  it("happy path: answers the delivery of the type for the resource, with its attempt and no body", async () => {
    const result = await findEvents({
      type: APPROVED,
      resource: "ORD-LONG",
      limit: 50,
    });
    expect(ids(result)).toEqual(["WH-OTHER-TYPE"]);
    expect(result.total).toBe(1);
    const [event] = result.events;
    expect(event?.attempts).toEqual([
      expect.objectContaining({ status: 200, latencyMs: 30 }),
    ]);
    expect(event).not.toHaveProperty("rawBody");
    expect(event).not.toHaveProperty("headers");
  });

  it("boundary: with 60 older deliveries of the type and one new one, limit 1 answers the new one and total counts all 61", async () => {
    const result = await findEvents({
      type: CAPTURED,
      resource: "ORD-LONG",
      limit: 1,
    });
    expect(ids(result)).toEqual(["WH-NEW"]);
    expect(result.total).toBe(61);
  });

  it("boundary: deliveries of other types for the resource are excluded", async () => {
    const result = await findEvents({
      type: CAPTURED,
      resource: "ORD-LONG",
      limit: 200,
    });
    expect(result.events).toHaveLength(61);
    expect(ids(result)).not.toContain("WH-OTHER-TYPE");
  });

  it("boundary: a resource with no deliveries answers no events and a total of 0", async () => {
    expect(await findEvents({ resource: "ORD-NEVER", limit: 50 })).toEqual({
      events: [],
      total: 0,
    });
  });

  it("boundary: a delivery naming the order only through related_order_id is found", async () => {
    const result = await findEvents({ resource: "ORD-RELATED", limit: 50 });
    expect(ids(result)).toEqual(["WH-RELATED"]);
  });

  it("boundary: a delivery naming the subscription only through related_subscription_id is found", async () => {
    const result = await findEvents({ resource: "I-SUBSCRIPTION", limit: 50 });
    expect(ids(result)).toEqual(["WH-SALE"]);
  });

  it("boundary: a seeded MOCK-RCV sample matching the filter is included", async () => {
    const result = await findEvents({ resource: "ORD-SEEDED", limit: 50 });
    expect(ids(result)).toEqual([`${MOCK_EVENT_ID_PREFIX}FIND`]);
  });

  it("boundary: newest first, and offset pages through the rest", async () => {
    const first = await findEvents({
      type: CAPTURED,
      resource: "ORD-LONG",
      limit: 2,
    });
    const second = await findEvents({
      type: CAPTURED,
      resource: "ORD-LONG",
      limit: 2,
      offset: 2,
    });
    expect(ids(first)).toEqual(["WH-NEW", "WH-OLD-059"]);
    expect(ids(second)).toEqual(["WH-OLD-058", "WH-OLD-057"]);
    expect(second.total).toBe(61);
  });

  it("boundary: a short last page and a page past the end both report the full total", async () => {
    const last = await findEvents({
      type: CAPTURED,
      resource: "ORD-LONG",
      limit: 10,
      offset: 60,
    });
    expect(ids(last)).toEqual(["WH-OLD-000"]);
    expect(last.total).toBe(61);
    const past = await findEvents({
      type: CAPTURED,
      resource: "ORD-LONG",
      limit: 10,
      offset: 500,
    });
    expect(past).toEqual({ events: [], total: 61 });
  });
});

describe("findEvents since", () => {
  const SINCE = "2026-08-01T12:00:00.000Z";

  beforeAll(async () => {
    await storeAt("2026-08-01T11:59:59.999Z", [
      delivery("WH-SINCE-BEFORE", CAPTURED, "2026-08-01T11:59:59.999Z", {
        id: "ORD-SINCE",
      }),
    ]);
    await storeAt(SINCE, [
      delivery("WH-SINCE-AT", CAPTURED, SINCE, { id: "ORD-SINCE" }),
    ]);
    // A polled delivery: PayPal dated it an hour before `since`, and PayPal
    // Emulator only fetched and stored it a minute after.
    await storeAt("2026-08-01T12:01:00.000Z", [
      {
        ...delivery("WH-SINCE-POLLED", CAPTURED, "2026-08-01T11:00:00.000Z", {
          id: "ORD-SINCE",
        }),
        verification: "polled",
      },
    ]);
  });

  it("boundary: excludes a delivery stored before since and includes one stored at it", async () => {
    const result = await findEvents({
      resource: "ORD-SINCE",
      since: SINCE,
      limit: 50,
    });
    expect(ids(result)).toContain("WH-SINCE-AT");
    expect(ids(result)).not.toContain("WH-SINCE-BEFORE");
  });

  it("boundary: includes a polled delivery dated before since but stored after it", async () => {
    const result = await findEvents({
      resource: "ORD-SINCE",
      since: SINCE,
      limit: 50,
    });
    expect(ids(result)).toEqual(["WH-SINCE-AT", "WH-SINCE-POLLED"]);
    expect(result.total).toBe(2);
  });
});

describe("findWebhookObservation (the runner's findWebhook)", () => {
  const EPOCH = "1970-01-01T00:00:00.000Z";

  it("boundary (#854): with 60 older deliveries of the type for the resource and one new one, it returns the new one", async () => {
    expect(await findWebhookObservation(CAPTURED, "ORD-LONG", EPOCH)).toEqual({
      id: "WH-NEW",
      type: CAPTURED,
      forwarded: true,
      attempts: 1,
      lastStatus: 200,
    });
  });

  it("boundary: a resource with deliveries of other types only returns null", async () => {
    expect(
      await findWebhookObservation(
        "PAYMENT.CAPTURE.REFUNDED",
        "ORD-LONG",
        EPOCH,
      ),
    ).toBeNull();
  });

  it("boundary: deliveries stored only before since return null", async () => {
    expect(
      await findWebhookObservation(
        CAPTURED,
        "ORD-LONG",
        new Date(Date.now() + 60_000).toISOString(),
      ),
    ).toBeNull();
  });
});

describe("a saved workflow's webhook assertion against the real store", () => {
  const ORDER = "ORD-RUNNER-HISTORY";

  /** One capture step asserting its webhook was accepted. */
  const definition: WorkflowDefinition = {
    format: WORKFLOW_FORMAT,
    version: WORKFLOW_VERSION,
    name: "Capture with a long delivery history",
    steps: [
      {
        kind: "request",
        name: "Capture",
        method: "POST",
        path: `/v2/checkout/orders/${ORDER}/capture`,
        headers: {},
        extract: [],
        assert: [
          {
            kind: "webhook",
            eventType: CAPTURED,
            resourceId: ORDER,
            handler: "accepted",
            withinMs: 2_000,
          },
        ],
        continueOnFailure: false,
      },
    ],
  };

  /**
   * Ports with the real lookup. `send` stands in for the emulator: when
   * `delivers` is set it stores the capture's webhook before answering, as
   * the emulator does. The clock advances only by the runner's own sleeps.
   */
  function ports(delivers: boolean): RunnerPorts {
    let clock = Date.now();
    return {
      async send(_request: OutgoingRequest): Promise<SendResult> {
        if (delivers) {
          await addEvent(
            delivery("WH-RUNNER-CAUSED", CAPTURED, new Date().toISOString(), {
              id: ORDER,
            }),
          );
        }
        return {
          ok: true,
          status: 201,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: ORDER, status: "COMPLETED" }),
          durationMs: 5,
        };
      },
      findWebhook: findWebhookObservation,
      async sleep(ms) {
        clock += ms;
      },
      now: () => clock,
      nowIso: () => new Date().toISOString(),
      newRequestId: () => "key-1",
      supportsRequestId: () => false,
      capability: () => ({ servedOffline: true, sandboxComparison: null }),
      async save() {},
    };
  }

  function start() {
    return createRun({
      id: "wr-000000001263",
      workflowId: "wf-000000001263",
      definition: structuredClone(definition),
      target: "emulator",
      startedAt: new Date().toISOString(),
      builtIns: {
        returnUrl: "http://localhost:2999/approve",
        cancelUrl: "http://localhost:2999/approve?cancelled=1",
      },
    });
  }

  beforeAll(async () => {
    // An earlier run's history: 60 deliveries of the asserted type for the
    // order, every one stored a day ago. The last one was REFUSED, so a run
    // that read it would fail the "accepted" assertion.
    const earlier = history("WH-RUNNER-OLD", CAPTURED, ORDER, 60).map(
      (event, i) =>
        i === 59
          ? {
              ...event,
              forwarded: false,
              attempts: [{ ...at(event.attempts, 0), status: 500 }],
            }
          : event,
    );
    await storeAt(new Date(Date.now() - 86_400_000).toISOString(), earlier);
  });

  it("only older deliveries of the type, none caused by this run: fails with the existing message", async () => {
    const run = await advanceRun(start(), ports(false));
    expect(run.status).toBe("failed");
    expect(run.firstFailure?.observed).toBe(
      `no ${CAPTURED} naming ${ORDER} arrived in time`,
    );
  });

  it("more than 50 earlier deliveries of the asserted type: passes on the delivery the run caused", async () => {
    const run = await advanceRun(start(), ports(true));
    expect(run.status).toBe("passed");
    expect(run.steps[0]?.assertions[0]?.observed).toBe(
      "delivered WH-RUNNER-CAUSED, accepted by your handler (200)",
    );
  });
});
