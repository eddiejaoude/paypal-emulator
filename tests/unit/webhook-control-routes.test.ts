/**
 * The webhook control routes (#1263), offline, against a real temporary data
 * directory and a stubbed forward target standing in for the developer's
 * handler.
 *
 * @route /api/paypal-emulator/webhooks
 * @route /api/paypal-emulator/webhooks/fire
 *
 * What a test harness observes: the fire route delivers the event the Test
 * Lab delivers and answers what the handler did; the list route answers that
 * delivery, filtered and paged, with its attempts and no body; each malformed
 * request is a 400 naming what was wrong and changes nothing; and the
 * action's own refusals are a 409 carrying its sentence, with nothing stored.
 * The tunnel and Cloudflare-edge refusals of both routes are
 * route-handler-local-gate.test.ts's, which discovers every route.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type * as ListRoute from "@/app/api/paypal-emulator/webhooks/route";
import type * as FireRoute from "@/app/api/paypal-emulator/webhooks/fire/route";
import type * as StateStore from "@/lib/state-store";
import { SAMPLE_ORDERS } from "@/lib/sample-ids";
import { WEBHOOK_EVENTS } from "@/types";
import { at } from "../support/at";
import { loopbackRequest } from "../support/loopback-request";
import { tempDataDir } from "../support/temp-data-dir";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

/** Whether the sandbox snapshot is showing, per test. */
const snapshot = vi.hoisted(() => ({ active: false }));
vi.mock("@/lib/state-store", async (importOriginal) => ({
  ...(await importOriginal<typeof StateStore>()),
  sandboxSnapshotActive: () => snapshot.active,
}));

tempDataDir("webhook-control-routes", {
  environment: "offline",
  noForwardUrl: true,
});

const FORWARD_URL = "http://127.0.0.1:59999/hooks";

/** What the stubbed handler answers next: a status, or no answer at all. */
let handlerAnswer: number | "no-answer" = 200;
/** Every body the stubbed handler was sent, in order. */
let delivered: Array<Record<string, unknown>> = [];

vi.stubGlobal(
  "fetch",
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== FORWARD_URL) {
      throw new Error(`webhook-control-routes.test.ts does not call ${url}`);
    }
    delivered.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    if (handlerAnswer === "no-answer") throw new TypeError("fetch failed");
    return new Response("ok", { status: handlerAnswer });
  }),
);

let list: typeof ListRoute;
let fire: typeof FireRoute;

beforeAll(async () => {
  // Deferred, as every store-backed unit file here imports: the data dir has
  // to be in place first (tempDataDir).
  list = await import("@/app/api/paypal-emulator/webhooks/route");
  fire = await import("@/app/api/paypal-emulator/webhooks/fire/route");
  const { ensureOfflineSeed } = await import("@/lib/emulator/seed");
  await ensureOfflineSeed();
});

beforeEach(() => {
  handlerAnswer = 200;
  delivered = [];
  snapshot.active = false;
  process.env.PAYPAL_EMULATOR_FORWARD_URL = FORWARD_URL;
});

afterAll(() => {
  delete process.env.PAYPAL_EMULATOR_FORWARD_URL;
});

function get(query: string, headers: Record<string, string> = {}) {
  return list.GET(
    loopbackRequest(`/api/paypal-emulator/webhooks${query}`, "GET", {
      headers,
    }),
  );
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return fire.POST(
    loopbackRequest("/api/paypal-emulator/webhooks/fire", "POST", {
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

interface ListAnswer {
  events: Array<{
    id: string;
    type: string;
    receivedAt: string;
    attempts: Array<{ status: number | null; error?: string }>;
  }>;
  total: number;
  limit: number;
  offset: number;
}

interface FireAnswerBody {
  delivered: boolean;
  status: number | null;
  eventIds: string[];
  forwardUrl: string;
  message?: string;
  meta?: Record<string, string>;
  error?: string;
}

async function stored(): Promise<number> {
  const { countEvents } = await import("@/lib/webhook-store");
  return countEvents();
}

/** A delivered payload's `resource`, without the values minted per fire. */
function stable(body: Record<string, unknown>): unknown {
  return JSON.parse(
    JSON.stringify(body.resource, (key, value: unknown) =>
      key.endsWith("_time") ? undefined : value,
    ),
  );
}

describe("POST /api/paypal-emulator/webhooks/fire", () => {
  it("happy path: delivers one event, answers 200, and the list then shows it with one attempt", async () => {
    const res = await post({ eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED });
    expect(res.status).toBe(200);
    const body = (await res.json()) as FireAnswerBody;
    expect(body).toMatchObject({
      delivered: true,
      status: 200,
      forwardUrl: FORWARD_URL,
    });
    expect(body.eventIds).toHaveLength(1);
    const listed = (await (
      await get(`?type=${WEBHOOK_EVENTS.CAPTURE_COMPLETED}&limit=1`)
    ).json()) as ListAnswer;
    expect(at(listed.events, 0).id).toBe(at(body.eventIds, 0));
    expect(at(listed.events, 0).attempts).toEqual([
      expect.objectContaining({ status: 200 }),
    ]);
  });

  it("names a stored order: the payload carries its id and amount, and its stored state moves as the Test Lab fire moves it", async () => {
    const { getOrderById } = await import("@/lib/sync-store");
    const order = await getOrderById(SAMPLE_ORDERS.readyToCapture);
    expect(order?.status).toBe("APPROVED");
    const res = await post({
      eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      resource: { id: SAMPLE_ORDERS.readyToCapture, type: "order" },
    });
    expect(res.status).toBe(200);
    const { eventIds } = (await res.json()) as FireAnswerBody;
    const resource = at(delivered, 0).resource as {
      amount: { value: string; currency_code: string };
      supplementary_data: { related_ids: { order_id: string } };
    };
    expect(resource.supplementary_data.related_ids.order_id).toBe(
      SAMPLE_ORDERS.readyToCapture,
    );
    expect(resource.amount).toEqual({
      value: order?.amount.toFixed(2),
      currency_code: order?.currency,
    });
    expect((await getOrderById(SAMPLE_ORDERS.readyToCapture))?.status).toBe(
      "COMPLETED",
    );
    // The list finds it by the order id it names, newest first.
    const listed = (await (
      await get(
        `?type=${WEBHOOK_EVENTS.CAPTURE_COMPLETED}&resource=${SAMPLE_ORDERS.readyToCapture}`,
      )
    ).json()) as ListAnswer;
    expect(at(listed.events, 0).id).toBe(at(eventIds, 0));
  });

  it("resolves the named order to the stored row the Test Lab picker sends", async () => {
    const { getPaymentById } = await import("@/lib/sync-store");
    const { paymentFireResource } = await import("@/lib/fire-resource");
    const { sandboxFireMockWebhook } = await import("@/app/actions/sandbox");
    const payment = await getPaymentById(SAMPLE_ORDERS.euro);
    if (!payment) throw new Error("The sample euro order is not seeded.");
    await sandboxFireMockWebhook(
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      paymentFireResource(payment),
    );
    await post({
      eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      resource: { id: SAMPLE_ORDERS.euro, type: "order" },
    });
    expect(delivered).toHaveLength(2);
    expect(stable(at(delivered, 1))).toEqual(stable(at(delivered, 0)));
  });

  it("delivery duplicate: one event id with two attempts", async () => {
    const res = await post({
      eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      delivery: { mode: "duplicate" },
    });
    const body = (await res.json()) as FireAnswerBody;
    expect(body).toMatchObject({ delivered: true, status: 200 });
    expect(body.eventIds).toHaveLength(1);
    expect(delivered).toHaveLength(2);
    const listed = (await (
      await get(`?type=${WEBHOOK_EVENTS.CAPTURE_COMPLETED}&limit=1`)
    ).json()) as ListAnswer;
    expect(at(listed.events, 0).id).toBe(at(body.eventIds, 0));
    expect(at(listed.events, 0).attempts).toHaveLength(2);
  });

  it("delivery out-of-order: two event ids, in the order they were delivered", async () => {
    const res = await post({
      eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
      delivery: {
        mode: "out-of-order",
        secondEventType: WEBHOOK_EVENTS.ORDER_COMPLETED,
      },
    });
    const body = (await res.json()) as FireAnswerBody;
    expect(body.delivered).toBe(true);
    expect(body.eventIds).toEqual(delivered.map((event) => event.id));
    expect(delivered.map((event) => event.event_type)).toEqual([
      WEBHOOK_EVENTS.ORDER_COMPLETED,
      WEBHOOK_EVENTS.CAPTURE_COMPLETED,
    ]);
  });

  it("a handler answering 500: delivered false, status 500", async () => {
    handlerAnswer = 500;
    const res = await post({ eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      delivered: false,
      status: 500,
      error: "Endpoint returned 500.",
    });
  });

  it("a target that does not answer: status null and an error", async () => {
    handlerAnswer = "no-answer";
    const res = await post({ eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED });
    expect(res.status).toBe(200);
    const body = (await res.json()) as FireAnswerBody;
    expect(body).toMatchObject({ delivered: false, status: null });
    expect(body.error).toMatch(/Your app did not answer that delivery/);
    expect(body.eventIds).toHaveLength(1);
  });

  describe("the action's refusals: 409, its sentence, nothing stored", () => {
    async function refused(body: unknown, message: RegExp): Promise<void> {
      const before = await stored();
      const res = await post(body);
      expect(res.status).toBe(409);
      const answer = (await res.json()) as { name: string; message: string };
      expect(answer.name).toBe("PAYPAL_EMULATOR_WEBHOOK_NOT_FIRED");
      expect(answer.message).toMatch(message);
      expect(await stored()).toBe(before);
      expect(delivered).toEqual([]);
    }

    it("no forward target", async () => {
      delete process.env.PAYPAL_EMULATOR_FORWARD_URL;
      await refused(
        { eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED },
        /No forward target is set/,
      );
    });

    it("an event type PayPal Emulator does not track", async () => {
      await refused(
        { eventType: "PAYMENT.CAPTURE.INVENTED" },
        /^Unknown event type\./,
      );
    });

    it("an unknown delivery mode", async () => {
      await refused(
        {
          eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
          delivery: { mode: "sideways" },
        },
        /^Unknown delivery mode\.$/,
      );
    });

    it("the sandbox snapshot", async () => {
      snapshot.active = true;
      await refused(
        { eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED },
        /Firing a mock webhook/,
      );
    });
  });

  describe("a malformed request: 400, nothing fired", () => {
    it.each([
      ["malformed JSON", "{not json", /Send a JSON body/],
      ["a JSON array", "[]", /Send a JSON object/],
      ["no eventType", {}, /eventType must be/],
      ["an empty eventType", { eventType: "" }, /eventType must be/],
      [
        "an unknown field",
        { eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED, extra: 1 },
        /Unknown field "extra"/,
      ],
      [
        "a resource id that is not a PayPal id",
        {
          eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
          resource: { id: "../x", type: "order" },
        },
        /resource\.id must be a PayPal id/,
      ],
      [
        "an unknown resource type",
        {
          eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
          resource: { id: "INV2-AAAA", type: "invoice" },
        },
        /resource\.type must be "order" or "subscription"/,
      ],
      [
        "an unknown resource field",
        {
          eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
          resource: { id: "ORD-1", type: "order", amount: 5 },
        },
        /Unknown field "resource\.amount"/,
      ],
      [
        "a delivery with no mode",
        { eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED, delivery: {} },
        /delivery must be an object with a "mode"/,
      ],
      [
        "an unknown delivery field",
        {
          eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
          delivery: { mode: "normal", times: 3 },
        },
        /Unknown field "delivery\.times"/,
      ],
      [
        "a delay that is not a number",
        {
          eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
          delivery: { mode: "delayed", delaySeconds: "5" },
        },
        /delivery\.delaySeconds must be a number/,
      ],
    ])("%s", async (_case, body, message) => {
      const before = await stored();
      const res = await post(body);
      expect(res.status).toBe(400);
      const answer = (await res.json()) as { name: string; message: string };
      expect(answer.name).toBe("PAYPAL_EMULATOR_BAD_REQUEST");
      expect(answer.message).toMatch(message);
      expect(answer.message).toMatch(/Nothing was fired\.$/);
      expect(await stored()).toBe(before);
      expect(delivered).toEqual([]);
    });
  });

  it("refuses a page on another origin with 403 before anything is fired", async () => {
    const res = await post(
      { eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED },
      { origin: "https://evil.example" },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_FORBIDDEN_ORIGIN",
    });
    expect(delivered).toEqual([]);
  });
});

describe("GET /api/paypal-emulator/webhooks", () => {
  it("answers newest first with the default limit, each event with its attempts and no body or headers", async () => {
    const res = await get("");
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListAnswer;
    expect(body.limit).toBe(50);
    expect(body.offset).toBe(0);
    expect(body.events.length).toBeGreaterThan(0);
    expect(body.total).toBeGreaterThanOrEqual(body.events.length);
    // Newest first: no event was received after the one listed before it.
    // Seeded samples and this file's fires make the page mixed and dated.
    const received = body.events.map((event) => event.receivedAt);
    expect(new Set(received).size).toBeGreaterThan(1);
    expect(received).toEqual([...received].sort().reverse());
    for (const event of body.events) {
      expect(event).toHaveProperty("attempts");
      expect(event).not.toHaveProperty("rawBody");
      expect(event).not.toHaveProperty("headers");
    }
  });

  it("with more matches than limit, total reports the full count and offset pages", async () => {
    for (let i = 0; i < 3; i += 1) {
      await post({
        eventType: WEBHOOK_EVENTS.CAPTURE_DENIED,
        resource: { id: "ORD-PAGED", type: "order" },
      });
    }
    const first = (await (
      await get(
        `?type=${WEBHOOK_EVENTS.CAPTURE_DENIED}&resource=ORD-PAGED&limit=2`,
      )
    ).json()) as ListAnswer;
    const second = (await (
      await get(
        `?type=${WEBHOOK_EVENTS.CAPTURE_DENIED}&resource=ORD-PAGED&limit=2&offset=2`,
      )
    ).json()) as ListAnswer;
    expect(first.events).toHaveLength(2);
    expect(first.total).toBe(3);
    expect(second.events).toHaveLength(1);
    expect(second.total).toBe(3);
    const all = [...first.events, ...second.events].map((event) => event.id);
    expect(new Set(all).size).toBe(3);
  });

  it("a resource with no deliveries answers no events and a total of 0", async () => {
    expect(await (await get("?resource=ORD-NOTHING-HERE")).json()).toEqual({
      events: [],
      total: 0,
      limit: 50,
      offset: 0,
    });
  });

  it("since keeps only what was stored at or after it, normalized from an offset", async () => {
    const res = await post({
      eventType: WEBHOOK_EVENTS.CAPTURE_REVERSED,
      resource: { id: "ORD-SINCE-ROUTE", type: "order" },
    });
    const { eventIds } = (await res.json()) as FireAnswerBody;
    const future = "2999-01-01T01:00:00+01:00";
    const past = "2000-01-01T00:00:00Z";
    const later = (await (
      await get(`?resource=ORD-SINCE-ROUTE&since=${encodeURIComponent(future)}`)
    ).json()) as ListAnswer;
    const earlier = (await (
      await get(`?resource=ORD-SINCE-ROUTE&since=${encodeURIComponent(past)}`)
    ).json()) as ListAnswer;
    expect(later.events).toEqual([]);
    expect(earlier.events.map((event) => event.id)).toEqual(eventIds);
  });

  it.each([
    ["limit=201", "limit"],
    ["limit=0", "limit"],
    ["limit=abc", "limit"],
    ["limit=1.5", "limit"],
    ["offset=-1", "offset"],
    ["since=yesterday", "since"],
    ["since=2026-10-29T10:00:00", "since"],
    ["since=2026-02-30T10:00:00Z", "since"],
    ["type=payment.capture", "type"],
    ["type=PAYMENT", "type"],
    [`type=${"A.".repeat(50)}B`, "type"],
    ["resource=../x", "resource"],
    ["page=2", '"page"'],
    ["type=A.B&type=C.D", "type"],
  ])("refuses %s with a 400 naming %s", async (query, parameter) => {
    const res = await get(`?${query}`);
    expect(res.status).toBe(400);
    const answer = (await res.json()) as { name: string; message: string };
    expect(answer.name).toBe("PAYPAL_EMULATOR_BAD_REQUEST");
    expect(answer.message).toContain(parameter);
  });

  it("accepts an event name with a hyphenated segment", async () => {
    const res = await get("?type=VAULT.PAYMENT-TOKEN.CREATED");
    expect(res.status).toBe(200);
  });
});

describe("MCP fire_mock_webhook", () => {
  async function tool() {
    const { TOOLS } = await import("@/lib/mcp/tools");
    const found = TOOLS.find((entry) => entry.name === "fire_mock_webhook");
    if (!found) throw new Error("fire_mock_webhook is not registered.");
    return found;
  }

  it("fires the payload the route fires for the same resource", async () => {
    const resource = { id: SAMPLE_ORDERS.kozlovCaptured, type: "order" };
    await post({ eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED, resource });
    await (
      await tool()
    ).handler({ eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED, resource });
    expect(delivered).toHaveLength(2);
    expect(stable(at(delivered, 1))).toEqual(stable(at(delivered, 0)));
  });

  it("refuses a bad resource the way the route does, firing nothing", async () => {
    await expect(
      (await tool()).handler({
        eventType: WEBHOOK_EVENTS.CAPTURE_COMPLETED,
        resource: { id: "../x", type: "order" },
      }),
    ).rejects.toThrow(/resource\.id must be a PayPal id/);
    expect(delivered).toEqual([]);
  });
});
