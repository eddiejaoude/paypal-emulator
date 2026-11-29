/**
 * The journey store (lib/journey-store.ts) — which recorded evidence belongs
 * to which journey.
 *
 * The session is the only thing stored. Everything a journey shows is
 * projected from the records, so the invariants worth pinning here are the
 * ones about ownership: one open recording at a time, a saved journey frozen
 * at the moment it stopped, and two concurrent checkouts that never borrow
 * each other's calls.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { tempDataDir } from "../support/temp-data-dir";
import type * as ApiLogStore from "@/lib/api-log-store";
import type * as Env from "@/lib/env";
import { buildJourney } from "@/lib/journey-model";
import type { JourneyRow } from "@/lib/journey-store";
import type { ResourceKind } from "@/lib/request-correlation";
import { SAMPLE_SUBSCRIBERS } from "@/lib/sample-ids";
import type { ForwardAttempt } from "@/lib/webhook-store";

/* The recorded-call read every live journey build starts with, kept genuine
   and only wrapped in a spy. A stamped row is meant to be served from its
   own columns, and what that means is that this read never happens for it. */
vi.mock("@/lib/api-log-store", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiLogStore>();
  return {
    ...actual,
    getApiLogsForSession: vi.fn(actual.getApiLogsForSession),
  };
});

/* The mode resolver, kept genuine and only wrapped, so a test can stand on
   the sandbox. This file runs pinned offline with no stored profile, and
   each mode keeps its own database, so a sandbox store holding a delivery is
   reachable only by saying so here (#1395). */
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof Env>();
  return { ...actual, isOffline: vi.fn(actual.isOffline) };
});

/* The two actions under test call assertLocalRequest and refreshDashboard,
   which need a request context and the cache. A loopback host is what
   assertLocalRequest accepts; the store work behind the actions is real. */
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

tempDataDir("journey-store", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

/* Deferred, not static: every store module under test reads the data
   directory, and tempDataDir() has to have pointed PAYPAL_EMULATOR_DATA_DIR at this
   file's throwaway copy before any of them is evaluated. This is the shape
   every store test in tests/unit uses. */
const {
  activeRecordingId,
  buildJourneyFor,
  discardRecording,
  getJourneyRow,
  getRecordingJourney,
  journeyEvidenceForResource,
  keepSeparate,
  listJourneyRows,
  listJourneySummaries,
  MAX_SEED_ID_LENGTH,
  noteFocusOrder,
  saveRecording,
  startRecording,
  switchFocus,
} = await import("@/lib/journey-store");
const { addApiLog, getApiLogsForSession } = await import("@/lib/api-log-store");
const { isOffline } = await import("@/lib/env");
const { insertPayment } = await import("@/lib/sync-store");
const { addEvent } = await import("@/lib/webhook-store");
const { getDb } = await import("@/lib/db");
const { switchFocusAction, keepSeparateAction } =
  await import("@/app/actions/journey-recording");

/** The journey the page draws for a resource id: its evidence, built. */
async function journeyForResource(id: string) {
  const evidence = await journeyEvidenceForResource(id);
  return evidence ? buildJourney(evidence) : null;
}

/** Every live build's first read, so a test can count the builds a list did. */
const logReads = vi.mocked(getApiLogsForSession);

const ORDER_ID = "8XJ4517413602293K";

const OTHER_ORDER_ID = "9CV12345AB678901C";

const CAPTURE_ID = "3C679366HH908993F";

const SUBSCRIPTION_ID = SAMPLE_SUBSCRIBERS.chen;

let clock = 0;

/** One recorded proxy call, stamped with the recording that captured it. */
async function record(opts: {
  id: string;
  sessionId?: string;
  path: string;
  status?: number;
  responseBody: string;
  refs: readonly {
    id: string;
    kind: ResourceKind;
    source: "path" | "response";
  }[];
  createdAt?: string;
  durationMs?: number;
}): Promise<void> {
  clock += 1;
  await addApiLog({
    id: opts.id,
    method: "POST",
    path: opts.path,
    status: opts.status ?? 201,
    durationMs: opts.durationMs ?? 120,
    target: "emulator",
    requestHeaders: {},
    requestBody: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: "84.00" } }],
    }),
    responseBody: opts.responseBody,
    resourceRefs: opts.refs,
    createdAt:
      opts.createdAt ??
      new Date(
        Date.parse("2026-09-16T09:00:00.000Z") + clock * 1000,
      ).toISOString(),
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
  });
}

function createBody(orderId: string): string {
  return JSON.stringify({
    id: orderId,
    status: "CREATED",
    purchase_units: [{ amount: { currency_code: "USD", value: "84.00" } }],
  });
}

const CAPTURE_BODY = JSON.stringify({
  id: ORDER_ID,
  status: "COMPLETED",
  purchase_units: [
    {
      payments: {
        captures: [
          {
            id: CAPTURE_ID,
            status: "COMPLETED",
            amount: { currency_code: "USD", value: "84.00" },
          },
        ],
      },
    },
  ],
});

afterEach(async () => {
  const db = await getDb();
  await db.execute(`DELETE FROM journeys`);
  await db.execute(`DELETE FROM api_log_resources`);
  await db.execute(`DELETE FROM api_logs`);
  await db.execute(`DELETE FROM webhook_events`);
  clock = 0;
  vi.mocked(isOffline).mockReset();
});

describe("the recording session", () => {
  it("opens one session and stamps that id on the calls it captures", async () => {
    const row = await startRecording("app");
    expect(row.status).toBe("recording");
    expect(row.mode).toBe("offline");
    expect(await activeRecordingId()).toBe(row.recordingId);
  });

  it("joins the open session instead of opening a rival one", async () => {
    const first = await startRecording("app");
    const second = await startRecording("example");
    expect(second.id).toBe(first.id);
    // The source of the OPEN session wins: a second tab does not relabel a
    // recording that is already running.
    expect(second.source).toBe("app");
  });

  it("opens exactly one recording when two starts race", async () => {
    // Two tabs, or a double submit: both read no open recording and both try
    // to insert. The partial unique index refuses the loser, and the loser
    // returns the row the winner opened rather than a second one nothing can
    // reach (#444 review).
    const [first, second] = await Promise.all([
      startRecording("app"),
      startRecording("app"),
    ]);
    expect(first.id).toBe(second.id);
    const db = await getDb();
    const open = await db.execute(
      `SELECT id FROM journeys WHERE status = 'recording'`,
    );
    expect(open.rows).toHaveLength(1);
  });

  it("stops stamping once the recording is saved, and lists it as history", async () => {
    const row = await startRecording("app");
    await saveRecording(row.id);
    expect(await activeRecordingId()).toBeNull();
    expect(await getRecordingJourney()).toBeNull();
    const saved = await getJourneyRow(row.id);
    expect(saved?.status).toBe("saved");
    expect(saved?.savedAt).toBeTruthy();
    expect(saved?.endedAt).toBeTruthy();
    expect((await listJourneyRows(50)).map((item) => item.id)).toEqual([
      row.id,
    ]);
  });

  it("keeps no journey for a discarded recording", async () => {
    const row = await startRecording("app");
    await discardRecording(row.id);
    expect(await activeRecordingId()).toBeNull();
    expect((await getJourneyRow(row.id))?.status).toBe("discarded");
    expect(await listJourneyRows(50)).toEqual([]);
  });

  it("refuses to save or discard a recording that already stopped", async () => {
    const row = await startRecording("app");
    await saveRecording(row.id);
    await discardRecording(row.id);
    // The save stands: a stopped recording is not reopened by a later call.
    expect((await getJourneyRow(row.id))?.status).toBe("saved");
  });

  it("answers nothing for an id that was never recorded", async () => {
    expect(await getJourneyRow("jr_nope")).toBeNull();
    expect(await getJourneyRow("")).toBeNull();
  });
});

describe("building a journey from stamped calls", () => {
  it("takes only the calls its own recording captured", async () => {
    const row = await startRecording("app");
    await record({
      id: "log-mine",
      sessionId: row.recordingId,
      path: "/v2/checkout/orders",
      responseBody: createBody(ORDER_ID),
      refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
    });
    // Recorded by the proxy with no session open: real traffic, no journey.
    await record({
      id: "log-unstamped",
      path: "/v2/checkout/orders",
      responseBody: createBody(OTHER_ORDER_ID),
      refs: [{ id: OTHER_ORDER_ID, kind: "order", source: "response" }],
    });

    const journey = await buildJourneyFor(row);
    expect(journey.focusOrderId).toBe(ORDER_ID);
    expect(journey.events).toHaveLength(1);
    expect(journey.otherRoots).toEqual([]);
  });

  it("derives the focus in memory but writes nothing: the read path is read-only", async () => {
    const row = await startRecording("app");
    await record({
      id: "log-create",
      sessionId: row.recordingId,
      path: "/v2/checkout/orders",
      responseBody: createBody(ORDER_ID),
      refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
    });
    const journey = await buildJourneyFor(row);
    // The projection names the focus from the evidence in memory.
    expect(journey.focusOrderId).toBe(ORDER_ID);
    // But the build does not persist it. The proxy stamps the focus at
    // ingest (noteFocusOrder), so a render never writes (#444 review): the
    // row's focus_order_id is still NULL because no ingest ran in this test.
    expect((await getJourneyRow(row.id))?.focusOrderId).toBeUndefined();
  });

  it("correlates a delivery that names the capture, and ignores one that does not", async () => {
    const row = await startRecording("app");
    await record({
      id: "log-create",
      sessionId: row.recordingId,
      path: "/v2/checkout/orders",
      responseBody: createBody(ORDER_ID),
      refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
    });
    await record({
      id: "log-capture",
      sessionId: row.recordingId,
      path: `/v2/checkout/orders/${ORDER_ID}/capture`,
      responseBody: CAPTURE_BODY,
      refs: [
        { id: ORDER_ID, kind: "order", source: "path" },
        { id: CAPTURE_ID, kind: "capture", source: "response" },
      ],
    });

    await addEvent({
      id: "WH-OURS",
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: "2026-09-16T09:00:05.000Z",
      headers: {},
      rawBody: JSON.stringify({
        event_type: "PAYMENT.CAPTURE.COMPLETED",
        resource: { id: CAPTURE_ID },
      }),
      forwarded: false,
      attempts: [],
      verification: "paypal-emulator-signed",
      origin: "local",
      resourceId: CAPTURE_ID,
    });
    await addEvent({
      id: "WH-SOMEONE-ELSE",
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: "2026-09-16T09:00:06.000Z",
      headers: {},
      rawBody: JSON.stringify({
        event_type: "PAYMENT.CAPTURE.COMPLETED",
        resource: { id: "CAP-NOT-OURS" },
      }),
      forwarded: false,
      attempts: [],
      verification: "paypal-emulator-signed",
      origin: "local",
      resourceId: "CAP-NOT-OURS",
    });

    const journey = await buildJourneyFor(row);
    const webhookStep = journey.steps.find((step) => step.id === "webhook");
    expect(webhookStep?.state).toBe("completed");
    expect(JSON.stringify(journey.events)).not.toContain("CAP-NOT-OURS");
  });

  it("freezes a saved journey at the moment it stopped", async () => {
    const row = await startRecording("app");
    await record({
      id: "log-create",
      sessionId: row.recordingId,
      path: "/v2/checkout/orders",
      responseBody: createBody(ORDER_ID),
      refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
      createdAt: "2026-09-16T09:00:01.000Z",
    });
    await saveRecording(row.id);
    const saved = await getJourneyRow(row.id);
    if (!saved) throw new Error("saved journey missing");

    // A capture that arrives after the save belongs to whatever is recorded
    // next, not retroactively to this story. Dated from the row's own
    // ended_at so the case holds whatever the clock says.
    const afterSave = new Date(
      Date.parse(saved.endedAt ?? "") + 1_000,
    ).toISOString();
    await record({
      id: "log-late-capture",
      sessionId: row.recordingId,
      path: `/v2/checkout/orders/${ORDER_ID}/capture`,
      responseBody: CAPTURE_BODY,
      refs: [
        { id: ORDER_ID, kind: "order", source: "path" },
        { id: CAPTURE_ID, kind: "capture", source: "response" },
      ],
      createdAt: afterSave,
    });

    const journey = await buildJourneyFor(saved);
    expect(journey.events).toHaveLength(1);
    expect(journey.steps.find((step) => step.id === "captured")?.state).toBe(
      "waiting",
    );
    expect(journey.outcome).toBe("incomplete");
  });
});

describe("two checkouts in one recording", () => {
  async function twoRoots(): Promise<JourneyRow> {
    const row = await startRecording("app");
    await record({
      id: "log-create-1",
      sessionId: row.recordingId,
      path: "/v2/checkout/orders",
      responseBody: createBody(ORDER_ID),
      refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
    });
    await record({
      id: "log-create-2",
      sessionId: row.recordingId,
      path: "/v2/checkout/orders",
      responseBody: createBody(OTHER_ORDER_ID),
      refs: [{ id: OTHER_ORDER_ID, kind: "order", source: "response" }],
    });
    /* The proxy stamps the first create's order as the focus at ingest, so
       every read after that sees a persisted focus. buildJourneyFor no longer
       writes, so the fixture stamps it the way ingest would. */
    await noteFocusOrder(row.recordingId, ORDER_ID);
    return row;
  }

  it("offers the second root instead of merging it", async () => {
    const row = await twoRoots();
    const journey = await buildJourneyFor(row);
    expect(journey.focusOrderId).toBe(ORDER_ID);
    expect(journey.otherRoots.map((root) => root.orderId)).toEqual([
      OTHER_ORDER_ID,
    ]);
  });

  it("preserves the other checkout as its own journey and stops asking", async () => {
    const row = await twoRoots();
    await buildJourneyFor(row);
    await keepSeparate(row.id, OTHER_ORDER_ID);

    const open = await getJourneyRow(row.id);
    if (!open) throw new Error("recording missing");
    const journey = await buildJourneyFor(open);
    expect(journey.focusOrderId).toBe(ORDER_ID);
    expect(journey.otherRoots).toEqual([]);

    const sibling = (await listJourneyRows(50)).find(
      (item) => item.focusOrderId === OTHER_ORDER_ID,
    );
    expect(sibling).toBeDefined();
    expect(sibling?.id).not.toBe(row.id);
    if (!sibling) throw new Error("sibling missing");
    const siblingJourney = await buildJourneyFor(sibling);
    expect(siblingJourney.focusOrderId).toBe(OTHER_ORDER_ID);
    // Neither journey borrows the other's evidence.
    expect(JSON.stringify(siblingJourney.events)).not.toContain(ORDER_ID);
    expect(siblingJourney.events).toHaveLength(1);
  });

  it("keeps the abandoned checkout when the developer switches focus", async () => {
    const row = await twoRoots();
    await switchFocus(row.id, OTHER_ORDER_ID);

    const open = await getJourneyRow(row.id);
    expect(open?.focusOrderId).toBe(OTHER_ORDER_ID);
    expect(
      (await listJourneyRows(50)).map((item) => item.focusOrderId),
    ).toEqual([ORDER_ID]);
    if (!open) throw new Error("recording missing");
    const journey = await buildJourneyFor(open);
    expect(journey.otherRoots).toEqual([]);
  });

  it("keeps every unanswered concurrent checkout as its own journey on save", async () => {
    // Decision A: saving the focused checkout must not silently drop a second
    // one the developer left unanswered. Both survive, each its own journey.
    const row = await twoRoots();
    await saveRecording(row.id);

    const saved = await listJourneyRows(50);
    expect(saved).toHaveLength(2);
    expect(saved.map((item) => item.focusOrderId).sort()).toEqual(
      [ORDER_ID, OTHER_ORDER_ID].sort(),
    );

    // The second journey is built from its own evidence only: it names its
    // own order and never borrows the focused checkout's.
    const second = saved.find((item) => item.focusOrderId === OTHER_ORDER_ID);
    if (!second) throw new Error("second journey missing");
    const secondJourney = await buildJourneyFor(second);
    expect(secondJourney.focusOrderId).toBe(OTHER_ORDER_ID);
    expect(secondJourney.otherRoots).toEqual([]);
    expect(JSON.stringify(secondJourney.events)).not.toContain(ORDER_ID);
    expect(secondJourney.events).toHaveLength(1);

    // Both rows the save wrote are stamped, the focused one and the sibling,
    // so the list that renders them next projects neither.
    logReads.mockClear();
    expect(await listJourneySummaries(50)).toHaveLength(2);
    expect(logReads).not.toHaveBeenCalled();
  });

  it("ignores a keep-separate once the recording has stopped", async () => {
    const row = await twoRoots();
    await saveRecording(row.id);
    // Save already preserved the second checkout (Decision A), so two exist.
    expect(await listJourneyRows(50)).toHaveLength(2);
    // A keep-separate after the stop changes nothing: the recording is now
    // history, and cutSibling only ever runs on an open one.
    await keepSeparate(row.id, OTHER_ORDER_ID);
    expect(await listJourneyRows(50)).toHaveLength(2);
  });
});

describe("a journey inspected from a record", () => {
  it("builds one from an order id with no session behind it", async () => {
    await record({
      id: "log-inspect-create",
      path: "/v2/checkout/orders",
      responseBody: createBody(ORDER_ID),
      refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
    });
    await record({
      id: "log-inspect-capture",
      path: `/v2/checkout/orders/${ORDER_ID}/capture`,
      responseBody: CAPTURE_BODY,
      refs: [
        { id: ORDER_ID, kind: "order", source: "path" },
        { id: CAPTURE_ID, kind: "capture", source: "response" },
      ],
    });

    const journey = await journeyForResource(ORDER_ID);
    if (!journey) throw new Error("no journey");
    expect(journey.status).toBe("inspected");
    expect(journey.source).toBe("unknown");
    expect(journey.focusOrderId).toBe(ORDER_ID);
    // Five steps, not six: no session was open, so "PayPal Emulator is listening"
    // was never part of this story.
    expect(journey.steps.map((step) => step.id)).toEqual([
      "order-created",
      "approved",
      "captured",
      "webhook",
      "handler",
    ]);
    // Create, the approval the accepted capture proves, the capture, and the
    // webhook that has not arrived, drawn as an absence rather than omitted.
    expect(journey.events.map((event) => event.title)).toEqual([
      "Create order",
      "Buyer approved",
      "Capture order",
      "No webhook received yet",
    ]);
  });

  it("reaches the whole checkout from a capture id", async () => {
    await record({
      id: "log-seed-create",
      path: "/v2/checkout/orders",
      responseBody: createBody(ORDER_ID),
      refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
    });
    await record({
      id: "log-seed-capture",
      path: `/v2/checkout/orders/${ORDER_ID}/capture`,
      responseBody: CAPTURE_BODY,
      refs: [
        { id: ORDER_ID, kind: "order", source: "path" },
        { id: CAPTURE_ID, kind: "capture", source: "response" },
      ],
    });

    // Opened from the capture, which only ONE of the two calls named.
    const journey = await journeyForResource(CAPTURE_ID);
    if (!journey) throw new Error("no journey");
    expect(journey.focusOrderId).toBe(ORDER_ID);
    expect(
      journey.steps.find((step) => step.id === "order-created")?.state,
    ).toBe("completed");
  });

  it("answers nothing for an id, an empty string or an absurd id with no records", async () => {
    expect(await journeyForResource("ORD-NEVER-SEEN")).toBeNull();
    expect(await journeyForResource("")).toBeNull();
    expect(await journeyForResource("x".repeat(65))).toBeNull();
  });
});

describe("Transaction Search reconciliation", () => {
  it("shows a reporting row that references the order as a later match, not as the order", async () => {
    await record({
      id: "log-reported-create",
      path: "/v2/checkout/orders",
      responseBody: createBody(ORDER_ID),
      refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
    });
    await insertPayment(
      {
        kind: "transaction",
        id: "txn-row-key",
        transactionId: "8XV12345TR678901K",
        status: "COMPLETED",
        amount: 84,
        currency: "USD",
        customer: "journey.buyer@email.com",
        createdAt: "2026-09-16T11:00:00.000Z",
        paypalReferenceId: ORDER_ID,
        paypalReferenceType: "ODR",
      },
      "reporting",
    );

    const journey = await journeyForResource(ORDER_ID);
    if (!journey) throw new Error("no journey");
    const reported = journey.events.find(
      (event) => event.title === "Reported as a transaction",
    );
    expect(reported?.note).toBe("A later match, not merged with the order");
    // The two records keep their own ids and their own chips.
    expect(
      journey.resources.map((resource) => `${resource.kind}:${resource.id}`),
    ).toEqual(
      expect.arrayContaining([
        `Order:${ORDER_ID}`,
        "Reported transaction:8XV12345TR678901K",
      ]),
    );
  });
});

describe("seeds that are not an order", () => {
  it("inspects a subscription as its own story, with no checkout guide", async () => {
    await record({
      id: "log-subscription",
      path: "/v1/billing/subscriptions",
      responseBody: JSON.stringify({
        id: SUBSCRIPTION_ID,
        status: "APPROVAL_PENDING",
      }),
      refs: [{ id: SUBSCRIPTION_ID, kind: "subscription", source: "response" }],
    });

    const journey = await journeyForResource(SUBSCRIPTION_ID);
    if (!journey) throw new Error("no journey");
    expect(journey.root?.kind).toBe("subscription");
    expect(journey.steps).toEqual([]);
    expect(journey.title).toBe(`Subscription ${SUBSCRIPTION_ID}`);
    expect(journey.source).toBe("unknown");
  });

  it("starts the story at a call that went out first but was recorded later (#1397)", async () => {
    // A goes out at 0 ms and is recorded at 500 ms; B goes out at 100 ms and
    // is recorded first, at 200 ms.
    await record({
      id: "log-subscription-b",
      path: `/v1/billing/subscriptions/${SUBSCRIPTION_ID}/activate`,
      responseBody: "",
      refs: [{ id: SUBSCRIPTION_ID, kind: "subscription", source: "path" }],
      createdAt: "2026-09-16T09:00:00.200Z",
      durationMs: 100,
    });
    await record({
      id: "log-subscription-a",
      path: "/v1/billing/subscriptions",
      responseBody: JSON.stringify({
        id: SUBSCRIPTION_ID,
        status: "APPROVAL_PENDING",
      }),
      refs: [{ id: SUBSCRIPTION_ID, kind: "subscription", source: "response" }],
      createdAt: "2026-09-16T09:00:00.500Z",
      durationMs: 500,
    });

    const journey = await journeyForResource(SUBSCRIPTION_ID);
    if (!journey) throw new Error("no journey");
    expect(journey.startedAt).toBe("2026-09-16T09:00:00.000Z");
    expect(
      journey.events.map((event) => ({ title: event.title, at: event.at })),
    ).toEqual([
      { title: "POST subscriptions", at: 0 },
      { title: "POST activate", at: 100 },
    ]);
  });

  it("inspects a delivery by its transmission id when its payload names no order", async () => {
    await addEvent({
      id: "WH-STANDALONE",
      type: "BILLING.SUBSCRIPTION.ACTIVATED",
      receivedAt: "2026-09-16T12:00:00.000Z",
      headers: {},
      rawBody: JSON.stringify({
        event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
        resource: { id: SUBSCRIPTION_ID },
      }),
      forwarded: false,
      attempts: [],
      verification: "paypal-emulator-signed",
      origin: "local",
      resourceId: SUBSCRIPTION_ID,
    });

    const journey = await journeyForResource("WH-STANDALONE");
    if (!journey) throw new Error("no journey");
    expect(journey.root).toEqual({
      kind: "webhook",
      id: "WH-STANDALONE",
      label: "Webhook event",
    });
    expect(journey.steps).toEqual([]);
  });

  it("follows a delivery to the order its payload named", async () => {
    await record({
      id: "log-order-for-delivery",
      path: "/v2/checkout/orders",
      responseBody: createBody(ORDER_ID),
      refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
    });
    await addEvent({
      id: "WH-RELATED-ORDER",
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: "2026-09-16T12:05:00.000Z",
      headers: {},
      rawBody: JSON.stringify({
        event_type: "PAYMENT.CAPTURE.COMPLETED",
        resource: {
          id: CAPTURE_ID,
          supplementary_data: { related_ids: { order_id: ORDER_ID } },
        },
      }),
      forwarded: false,
      attempts: [],
      verification: "paypal-emulator-signed",
      origin: "local",
      resourceId: CAPTURE_ID,
      relatedOrderId: ORDER_ID,
    });

    const journey = await journeyForResource("WH-RELATED-ORDER");
    if (!journey) throw new Error("no journey");
    // The order is the better story, and the delivery is part of it.
    expect(journey.root?.kind).toBe("order");
    expect(journey.focusOrderId).toBe(ORDER_ID);
    expect(journey.steps).not.toEqual([]);
  });

  it("does not recurse on a delivery that names its own transmission id", async () => {
    // related_order_id equal to the delivery's own id would recurse without
    // bound. The guard follows the delivery-alone story instead (#444 review).
    await addEvent({
      id: "WH-SELF",
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: "2026-09-16T12:20:00.000Z",
      headers: {},
      rawBody: JSON.stringify({
        event_type: "PAYMENT.CAPTURE.COMPLETED",
        resource: { id: "WH-SELF" },
      }),
      forwarded: false,
      attempts: [],
      verification: "paypal-emulator-signed",
      origin: "local",
      resourceId: "WH-SELF",
      relatedOrderId: "WH-SELF",
    });

    const journey = await journeyForResource("WH-SELF");
    if (!journey)
      throw new Error("no journey: a self-naming delivery must not 404");
    expect(journey.root).toEqual({
      kind: "webhook",
      id: "WH-SELF",
      label: "Webhook event",
    });
    expect(journey.steps).toEqual([]);
  });

  it("follows a delivery to the order its payload named, even with no call for that order", async () => {
    // No call ever named ORD-NO-CALLS, but this delivery did, and a delivery
    // is a record: the order is the story and the delivery is part of it
    // (#1370). It used to fall through to the delivery alone.
    await addEvent({
      id: "WH-GHOST-ORDER",
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: "2026-09-16T12:25:00.000Z",
      headers: {},
      rawBody: JSON.stringify({
        event_type: "PAYMENT.CAPTURE.COMPLETED",
        resource: {
          id: CAPTURE_ID,
          supplementary_data: { related_ids: { order_id: "ORD-NO-CALLS" } },
        },
      }),
      forwarded: false,
      attempts: [],
      verification: "paypal-emulator-signed",
      origin: "local",
    });

    const journey = await journeyForResource("WH-GHOST-ORDER");
    if (!journey) throw new Error("no journey: a held delivery must not 404");
    expect(journey.root?.kind).toBe("order");
    expect(journey.focusOrderId).toBe("ORD-NO-CALLS");
    expect(journey.events.map((event) => event.id)).toContain("WH-GHOST-ORDER");
  });

  it("keeps a delivery whose named order cannot be read, rather than 404-ing it", async () => {
    // An order id longer than any stored id is refused before a lookup, so
    // the hop returns null and the read falls through to the delivery itself
    // rather than turning a delivery PayPal Emulator does hold into a 404
    // (#444 review).
    await addEvent({
      id: "WH-UNREADABLE-ORDER",
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: "2026-09-16T12:25:00.000Z",
      headers: {},
      rawBody: JSON.stringify({
        event_type: "PAYMENT.CAPTURE.COMPLETED",
        resource: {
          id: CAPTURE_ID,
          supplementary_data: {
            related_ids: { order_id: "O".repeat(MAX_SEED_ID_LENGTH + 1) },
          },
        },
      }),
      forwarded: false,
      attempts: [],
      verification: "paypal-emulator-signed",
      origin: "local",
    });

    const journey = await journeyForResource("WH-UNREADABLE-ORDER");
    if (!journey) throw new Error("no journey: a held delivery must not 404");
    expect(journey.root?.kind).toBe("webhook");
    expect(journey.steps).toEqual([]);
  });

  it("inspects one recorded call that linked to no resource at all", async () => {
    await record({
      id: "log-token-exchange",
      path: "/v1/oauth2/token",
      responseBody: JSON.stringify({ token_type: "Bearer", expires_in: 32400 }),
      refs: [],
      createdAt: "2026-09-16T09:00:00.500Z",
      durationMs: 40,
    });

    const journey = await journeyForResource("log-token-exchange");
    if (!journey) throw new Error("no journey");
    expect(journey.root).toEqual({
      kind: "request",
      id: "log-token-exchange",
      label: "API request",
    });
    expect(journey.steps).toEqual([]);
    // The story starts when the call went out, a round trip before the proxy
    // recorded it, so "Sent at 0 ms" is that moment and not createdAt (#1398).
    expect(journey.startedAt).toBe("2026-09-16T09:00:00.460Z");
    expect(
      journey.events.map(({ at, atLabel, durationMs }) => ({
        at,
        atLabel,
        durationMs,
      })),
    ).toEqual([{ at: 0, atLabel: "Sent at", durationMs: 40 }]);
  });
});

describe("the mode a delivery seed reads as (#1395)", () => {
  /* A delivery is not a call, so no recorded target says which mode it
     arrived in. The store it was read from does: each mode keeps its own
     database, which is what an id only a delivery named already reads
     (journeyEvidenceFromDeliveries, #1370). */
  async function deliverAboutSubscription(id: string, orderId?: string) {
    await addEvent({
      id,
      type: "BILLING.SUBSCRIPTION.ACTIVATED",
      receivedAt: "2026-09-16T12:00:00.000Z",
      headers: {},
      rawBody: JSON.stringify({
        event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
        resource: {
          id: SUBSCRIPTION_ID,
          ...(orderId
            ? { supplementary_data: { related_ids: { order_id: orderId } } }
            : {}),
        },
      }),
      forwarded: false,
      attempts: [],
      verification: "paypal-emulator-signed",
      origin: "local",
      resourceId: SUBSCRIPTION_ID,
    });
  }

  it.each([
    ["the emulator", true, "offline"],
    ["the sandbox", false, "sandbox"],
  ] as const)(
    "reads a delivery naming no order, inspected on %s, as that mode",
    async (_on, offline, mode) => {
      await deliverAboutSubscription("WH-MODE-ALONE");
      vi.mocked(isOffline).mockResolvedValue(offline);

      const journey = await journeyForResource("WH-MODE-ALONE");
      if (!journey) throw new Error("no journey");
      expect(journey.root?.kind).toBe("webhook");
      expect(journey.mode).toBe(mode);
    },
  );

  it.each([
    ["the emulator", true, "offline"],
    ["the sandbox", false, "sandbox"],
  ] as const)(
    "reads a delivery whose named order cannot be read, inspected on %s, as that mode",
    async (_on, offline, mode) => {
      // The hop to an over-length order id returns null before any read, so
      // the delivery alone is the story: the boundary that used to share the
      // literal "offline" with the no-order case.
      await deliverAboutSubscription(
        "WH-MODE-UNREADABLE",
        "O".repeat(MAX_SEED_ID_LENGTH + 1),
      );
      vi.mocked(isOffline).mockResolvedValue(offline);

      const journey = await journeyForResource("WH-MODE-UNREADABLE");
      if (!journey) throw new Error("no journey");
      expect(journey.root?.kind).toBe("webhook");
      expect(journey.mode).toBe(mode);
    },
  );

  it.each([
    ["the emulator", true, "offline"],
    ["the sandbox", false, "sandbox"],
  ] as const)(
    "reads an id only a delivery named, inspected on %s, as that mode",
    async (_on, offline, mode) => {
      // The same store answers the same question for the id the delivery
      // named as for the delivery itself, so the two seeds agree.
      await deliverAboutSubscription("WH-MODE-NAMED");
      vi.mocked(isOffline).mockResolvedValue(offline);

      const journey = await journeyForResource(SUBSCRIPTION_ID);
      if (!journey) throw new Error("no journey");
      expect(journey.root?.kind).toBe("webhook");
      expect(journey.mode).toBe(mode);
    },
  );

  it("keeps the mode the order's recorded calls name when the delivery is followed to its order", async () => {
    // A recorded call says which target answered, so that evidence wins
    // over the store's mode: the hop's journey is the order's, not the
    // delivery's.
    await record({
      id: "log-order-for-mode",
      path: "/v2/checkout/orders",
      responseBody: createBody(ORDER_ID),
      refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
    });
    await deliverAboutSubscription("WH-MODE-ORDER", ORDER_ID);
    vi.mocked(isOffline).mockResolvedValue(false);

    const journey = await journeyForResource("WH-MODE-ORDER");
    if (!journey) throw new Error("no journey");
    expect(journey.root?.kind).toBe("order");
    expect(journey.mode).toBe("offline");
  });
});

/**
 * One stored delivery whose payload names `resourceId`. The store reads the
 * linking ids out of the body, so the related order and subscription go
 * where PayPal puts them.
 */
async function deliver(opts: {
  id: string;
  type: string;
  resourceType: string;
  resourceId: string;
  relatedOrderId?: string;
  relatedSubscriptionId?: string;
  receivedAt?: string;
  attempts?: ForwardAttempt[];
}): Promise<void> {
  await addEvent({
    id: opts.id,
    type: opts.type,
    receivedAt: opts.receivedAt ?? "2026-09-16T12:00:00.000Z",
    headers: {},
    rawBody: JSON.stringify({
      event_type: opts.type,
      resource_type: opts.resourceType,
      resource: {
        id: opts.resourceId,
        ...(opts.relatedOrderId
          ? {
              supplementary_data: {
                related_ids: { order_id: opts.relatedOrderId },
              },
            }
          : {}),
        ...(opts.relatedSubscriptionId
          ? { billing_agreement_id: opts.relatedSubscriptionId }
          : {}),
      },
    }),
    forwarded: (opts.attempts ?? []).length > 0,
    attempts: opts.attempts ?? [],
    verification: "paypal-emulator-signed",
    origin: "local",
  });
}

const deliveryIds = (journey: { events: readonly { id: string }[] }) =>
  journey.events.map((event) => event.id).filter((id) => id.startsWith("WH-"));

describe("an id only a delivery named (#1370)", () => {
  it("inspects an order a delivery named as its checkout, delivery included", async () => {
    await deliver({
      id: "WH-NAMES-ORDER",
      type: "PAYMENT.CAPTURE.COMPLETED",
      resourceType: "capture",
      resourceId: CAPTURE_ID,
      relatedOrderId: ORDER_ID,
    });

    const journey = await journeyForResource(ORDER_ID);
    if (!journey) throw new Error("no journey: a delivered order must not 404");
    expect(journey.status).toBe("inspected");
    expect(journey.source).toBe("unknown");
    expect(journey.mode).toBe("offline");
    expect(journey.root?.kind).toBe("order");
    expect(journey.focusOrderId).toBe(ORDER_ID);
    expect(deliveryIds(journey)).toEqual(["WH-NAMES-ORDER"]);
  });

  it.each([
    ["capture", "PAYMENT.CAPTURE.COMPLETED", CAPTURE_ID],
    ["authorization", "PAYMENT.AUTHORIZATION.CREATED", "AUTH-OF-ORDER"],
    ["refund", "PAYMENT.CAPTURE.REFUNDED", "REF-OF-ORDER"],
  ] as const)(
    "reaches that checkout from the %s the delivery was about",
    async (resourceType, type, id) => {
      // The hop is shared by the three payment kinds (DELIVERED_KINDS and
      // paymentKind in lib/journey-store.ts), so each one is pinned: dropping
      // any of them would root the id as itself instead of its order.
      await deliver({
        id: `WH-${resourceType}-OF-ORDER`,
        type,
        resourceType,
        resourceId: id,
        relatedOrderId: ORDER_ID,
      });

      const journey = await journeyForResource(id);
      if (!journey) throw new Error("no journey");
      expect(journey.root?.kind).toBe("order");
      expect(journey.focusOrderId).toBe(ORDER_ID);
      expect(deliveryIds(journey)).toEqual([`WH-${resourceType}-OF-ORDER`]);
    },
  );

  it("inspects a subscription as its own story, every delivery that named it included", async () => {
    await deliver({
      id: "WH-SUB-ACTIVATED",
      type: "BILLING.SUBSCRIPTION.ACTIVATED",
      resourceType: "subscription",
      resourceId: SUBSCRIPTION_ID,
      receivedAt: "2026-09-16T12:00:00.000Z",
    });
    // A sale names its subscription only in related_subscription_id.
    await deliver({
      id: "WH-SUB-SALE",
      type: "PAYMENT.SALE.COMPLETED",
      resourceType: "sale",
      resourceId: "SALE-FOR-SUB",
      relatedSubscriptionId: SUBSCRIPTION_ID,
      receivedAt: "2026-09-16T12:05:00.000Z",
    });

    const journey = await journeyForResource(SUBSCRIPTION_ID);
    if (!journey) throw new Error("no journey");
    expect(journey.root).toEqual({
      kind: "subscription",
      id: SUBSCRIPTION_ID,
      label: "Subscription",
    });
    expect(journey.steps).toEqual([]);
    expect(deliveryIds(journey)).toEqual(["WH-SUB-ACTIVATED", "WH-SUB-SALE"]);
    // The evidence names the subscription, not a payment it never was, and
    // mid-sentence its kind is lower case.
    const sale = journey.events.find((event) => event.id === "WH-SUB-SALE");
    expect(sale?.evidenceLabel).toBe(
      `Subscription ${SUBSCRIPTION_ID} named in the webhook payload`,
    );
    expect(sale?.summary).toBe(
      `The delivery names subscription ${SUBSCRIPTION_ID} explicitly, and the signature over its raw body is PayPal Emulator's own.`,
    );
  });

  it("follows a sale to the subscription its payload names", async () => {
    await deliver({
      id: "WH-SALE",
      type: "PAYMENT.SALE.COMPLETED",
      resourceType: "sale",
      resourceId: "SALE-FOLLOWED",
      relatedSubscriptionId: SUBSCRIPTION_ID,
    });

    const journey = await journeyForResource("SALE-FOLLOWED");
    if (!journey) throw new Error("no journey");
    expect(journey.root?.kind).toBe("subscription");
    expect(journey.root?.id).toBe(SUBSCRIPTION_ID);
  });

  it.each([
    ["dispute", "dispute", "PP-D-1370"],
    ["invoices", "invoice", "INV2-1370"],
    ["payouts", "payout", "PAYOUT-1370"],
    ["payouts_item", "payout", "PAYOUT-ITEM-1370"],
    ["authorization", "authorization", "AUTH-1370"],
  ] as const)(
    "roots a %s delivery's resource as a %s with no checkout guide",
    async (resourceType, kind, id) => {
      await deliver({
        id: `WH-${id}`,
        type: "SOME.EVENT",
        resourceType,
        resourceId: id,
      });

      const journey = await journeyForResource(id);
      if (!journey) throw new Error("no journey");
      expect(journey.root?.kind).toBe(kind);
      expect(journey.steps).toEqual([]);
      expect(deliveryIds(journey)).toEqual([`WH-${id}`]);
    },
  );

  it("keeps a capture whose delivery names no order as its own story", async () => {
    await deliver({
      id: "WH-LONE-CAPTURE",
      type: "PAYMENT.CAPTURE.COMPLETED",
      resourceType: "capture",
      resourceId: "CAP-NO-ORDER",
    });

    const journey = await journeyForResource("CAP-NO-ORDER");
    if (!journey) throw new Error("no journey");
    expect(journey.root?.kind).toBe("capture");
    expect(journey.focusOrderId).toBeUndefined();
  });

  it("falls back to the delivery for a kind no root describes, with nothing to follow", async () => {
    await deliver({
      id: "WH-TOKEN",
      type: "VAULT.PAYMENT-TOKEN.CREATED",
      resourceType: "payment-token",
      resourceId: "TOKEN-1370",
    });

    const journey = await journeyForResource("TOKEN-1370");
    if (!journey) throw new Error("no journey: a delivered id must not 404");
    expect(journey.root).toEqual({
      kind: "webhook",
      id: "WH-TOKEN",
      label: "Webhook event",
    });
    expect(journey.mode).toBe("offline");
    // The delivery is on the trace, not only named as the root.
    expect(deliveryIds(journey)).toEqual(["WH-TOKEN"]);
    const token = journey.events.find((event) => event.id === "WH-TOKEN");
    expect(token?.summary).toBe(
      "This delivery is the story, and the signature over its raw body is PayPal Emulator's own.",
    );
    expect(token?.evidenceLabel).toBe(
      "Webhook event WH-TOKEN, the delivery itself",
    );
  });

  it("answers nothing for an id a payload carries in no field it is linked by", async () => {
    // Only resource.id, related order and related subscription link a
    // delivery; an id sitting anywhere else in the body is not a record of it.
    await addEvent({
      id: "WH-MENTIONS",
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: "2026-09-16T12:00:00.000Z",
      headers: {},
      rawBody: JSON.stringify({
        resource: { id: "CAP-OTHER", custom_id: "ORD-ONLY-MENTIONED" },
      }),
      forwarded: false,
      attempts: [],
      verification: "paypal-emulator-signed",
      origin: "local",
      resourceId: "CAP-OTHER",
    });

    expect(await journeyForResource("ORD-ONLY-MENTIONED")).toBeNull();
  });

  it("reads at most 50 deliveries for one id, the oldest first", async () => {
    for (let index = 0; index < 51; index += 1) {
      await deliver({
        id: `WH-MANY-${String(index).padStart(2, "0")}`,
        type: "BILLING.SUBSCRIPTION.UPDATED",
        resourceType: "subscription",
        resourceId: SUBSCRIPTION_ID,
        receivedAt: new Date(
          Date.parse("2026-09-16T12:00:00.000Z") + index * 1000,
        ).toISOString(),
      });
    }

    const journey = await journeyForResource(SUBSCRIPTION_ID);
    if (!journey) throw new Error("no journey");
    const ids = deliveryIds(journey);
    expect(ids).toHaveLength(50);
    expect(ids[0]).toBe("WH-MANY-00");
    expect(ids).not.toContain("WH-MANY-50");
  });
});

describe("the deliveries that named an inspected root (#1393)", () => {
  /** One recorded call naming `id` as `kind`, so the root has calls. */
  async function recordNaming(
    id: string,
    kind: ResourceKind,
    path: string,
  ): Promise<void> {
    await record({
      id: `log-${id}`,
      path,
      responseBody: JSON.stringify({ id }),
      refs: [{ id, kind, source: "response" }],
    });
  }

  it("lists every delivery that named a subscription with recorded calls, oldest first", async () => {
    await recordNaming(
      SUBSCRIPTION_ID,
      "subscription",
      "/v1/billing/subscriptions",
    );
    // Stored newest first, so the order on the trace is the read's, not the
    // insert's. The sale names its subscription only in
    // related_subscription_id.
    await deliver({
      id: "WH-SUB-SALE",
      type: "PAYMENT.SALE.COMPLETED",
      resourceType: "sale",
      resourceId: "SALE-FOR-SUB",
      relatedSubscriptionId: SUBSCRIPTION_ID,
      receivedAt: "2026-09-16T12:05:00.000Z",
    });
    await deliver({
      id: "WH-SUB-ACTIVATED",
      type: "BILLING.SUBSCRIPTION.ACTIVATED",
      resourceType: "subscription",
      resourceId: SUBSCRIPTION_ID,
      receivedAt: "2026-09-16T12:00:00.000Z",
    });

    const evidence = await journeyEvidenceForResource(SUBSCRIPTION_ID);
    if (!evidence) throw new Error("no journey");
    expect(evidence.calls.map((call) => call.id)).toEqual([
      `log-${SUBSCRIPTION_ID}`,
    ]);
    expect(evidence.deliveries.map((delivery) => delivery.id)).toEqual([
      "WH-SUB-ACTIVATED",
      "WH-SUB-SALE",
    ]);

    const journey = buildJourney(evidence);
    expect(journey.root?.kind).toBe("subscription");
    expect(journey.steps).toEqual([]);
    // Both deliveries came after the call, so the call's start stays the
    // story's: recorded at the record() clock's first tick, 09:00:01.000,
    // after 120 ms.
    expect(journey.startedAt).toBe("2026-09-16T09:00:00.880Z");
    expect(journey.events.map((event) => event.id)).toEqual([
      `log-${SUBSCRIPTION_ID}`,
      "WH-SUB-ACTIVATED",
      "WH-SUB-SALE",
    ]);
    expect(
      journey.events.find((event) => event.id === "WH-SUB-ACTIVATED")
        ?.evidenceLabel,
    ).toBe(`Subscription ${SUBSCRIPTION_ID} named in the webhook payload`);
  });

  it.each([
    [
      "invoice",
      "INV2-1393",
      "/v2/invoicing/invoices",
      "invoices",
      "INVOICING.INVOICE.PAID",
    ],
    [
      "payout",
      "PAYOUT-1393",
      "/v1/payments/payouts",
      "payouts",
      "PAYMENT.PAYOUTSBATCH.SUCCESS",
    ],
    [
      "dispute",
      "PP-D-1393",
      "/v1/customer/disputes/PP-D-1393",
      "dispute",
      "CUSTOMER.DISPUTE.CREATED",
    ],
  ] as const)(
    "an inspected %s with recorded calls lists the delivery that named %s, and not one naming another id of its kind",
    async (kind, id, path, resourceType, type) => {
      await recordNaming(id, kind, path);
      await deliver({ id: `WH-${id}`, type, resourceType, resourceId: id });
      // Same kind, different id: a payload that never named this root.
      await deliver({
        id: `WH-${id}-OTHER`,
        type,
        resourceType,
        resourceId: `${id}-OTHER`,
      });

      const journey = await journeyForResource(id);
      if (!journey) throw new Error("no journey");
      expect(journey.root?.kind).toBe(kind);
      expect(journey.steps).toEqual([]);
      expect(journey.events.map((event) => event.id)).toEqual([
        `log-${id}`,
        `WH-${id}`,
      ]);
    },
  );

  it("reads at most 50 deliveries for a root with recorded calls, the oldest first", async () => {
    await recordNaming(
      SUBSCRIPTION_ID,
      "subscription",
      "/v1/billing/subscriptions",
    );
    for (let index = 0; index < 51; index += 1) {
      await deliver({
        id: `WH-MANY-${String(index).padStart(2, "0")}`,
        type: "BILLING.SUBSCRIPTION.UPDATED",
        resourceType: "subscription",
        resourceId: SUBSCRIPTION_ID,
        receivedAt: new Date(
          Date.parse("2026-09-16T12:00:00.000Z") + index * 1000,
        ).toISOString(),
      });
    }

    const journey = await journeyForResource(SUBSCRIPTION_ID);
    if (!journey) throw new Error("no journey");
    const ids = deliveryIds(journey);
    expect(ids).toHaveLength(50);
    expect(ids[0]).toBe("WH-MANY-00");
    expect(ids.at(-1)).toBe("WH-MANY-49");
  });

  it("starts the story at a delivery that arrived before the first recorded call", async () => {
    // The record() clock starts at 09:00:01, so this delivery is earlier
    // than every call. Starting at the first call would pin it to 0 ms and
    // draw it after the call it preceded.
    await recordNaming(
      SUBSCRIPTION_ID,
      "subscription",
      "/v1/billing/subscriptions",
    );
    await deliver({
      id: "WH-EARLY",
      type: "BILLING.SUBSCRIPTION.ACTIVATED",
      resourceType: "subscription",
      resourceId: SUBSCRIPTION_ID,
      receivedAt: "2026-09-16T08:00:00.000Z",
    });

    const journey = await journeyForResource(SUBSCRIPTION_ID);
    if (!journey) throw new Error("no journey");
    expect(journey.startedAt).toBe("2026-09-16T08:00:00.000Z");
    expect(journey.events.map((event) => event.id)).toEqual([
      "WH-EARLY",
      `log-${SUBSCRIPTION_ID}`,
    ]);
  });

  it("keeps the call's start for a delivery that arrived while the call was in flight", async () => {
    // The call is recorded at 09:00:01.000 after 120 ms (record()), so it
    // went out at 09:00:00.880 and the story starts there. A delivery it
    // caused is stamped inside that window, before the call's createdAt: it
    // must not start the story, or the effect is drawn above its cause.
    await recordNaming(
      SUBSCRIPTION_ID,
      "subscription",
      "/v1/billing/subscriptions",
    );
    await deliver({
      id: "WH-IN-FLIGHT",
      type: "BILLING.SUBSCRIPTION.CREATED",
      resourceType: "subscription",
      resourceId: SUBSCRIPTION_ID,
      receivedAt: "2026-09-16T09:00:00.950Z",
    });

    const journey = await journeyForResource(SUBSCRIPTION_ID);
    if (!journey) throw new Error("no journey");
    expect(journey.startedAt).toBe("2026-09-16T09:00:00.880Z");
    expect(journey.events.map((event) => event.id)).toEqual([
      `log-${SUBSCRIPTION_ID}`,
      "WH-IN-FLIGHT",
    ]);
  });

  it("draws a delivery a later call caused after that call, not above it", async () => {
    // Two calls name the subscription: the create, recorded at 09:00:01.000,
    // and a cancel recorded at 09:00:02.000, each after 120 ms (record()), so
    // the cancel went out at 09:00:01.880. Its BILLING.SUBSCRIPTION.CANCELLED
    // is stamped inside that window, before the cancel's createdAt. Placing
    // the cancel at its createdAt drew the delivery above the call that
    // caused it, for every call but the first.
    await recordNaming(
      SUBSCRIPTION_ID,
      "subscription",
      "/v1/billing/subscriptions",
    );
    await record({
      id: "log-cancel",
      path: `/v1/billing/subscriptions/${SUBSCRIPTION_ID}/cancel`,
      status: 204,
      responseBody: "",
      refs: [{ id: SUBSCRIPTION_ID, kind: "subscription", source: "path" }],
    });
    await deliver({
      id: "WH-CANCELLED",
      type: "BILLING.SUBSCRIPTION.CANCELLED",
      resourceType: "subscription",
      resourceId: SUBSCRIPTION_ID,
      receivedAt: "2026-09-16T09:00:01.950Z",
    });

    const journey = await journeyForResource(SUBSCRIPTION_ID);
    if (!journey) throw new Error("no journey");
    expect(journey.events.map((event) => [event.id, event.at])).toEqual([
      [`log-${SUBSCRIPTION_ID}`, 0],
      ["log-cancel", 1000],
      ["WH-CANCELLED", 1070],
    ]);
  });

  it("shows a delivery seed whose payload names no order, with every forwarding attempt", async () => {
    await deliver({
      id: "WH-SEED",
      type: "BILLING.SUBSCRIPTION.ACTIVATED",
      resourceType: "subscription",
      resourceId: SUBSCRIPTION_ID,
      receivedAt: "2026-09-16T12:00:00.000Z",
      attempts: [
        {
          timestamp: "2026-09-16T12:00:01.000Z",
          targetUrl: "http://localhost:3000/api/webhooks/paypal",
          status: 500,
          latencyMs: 40,
        },
        {
          timestamp: "2026-09-16T12:01:00.000Z",
          targetUrl: "http://localhost:3000/api/webhooks/paypal",
          status: 200,
          latencyMs: 30,
        },
      ],
    });
    // Another delivery naming the same subscription is the subscription's
    // story, not this delivery's.
    await deliver({
      id: "WH-SEED-SIBLING",
      type: "BILLING.SUBSCRIPTION.UPDATED",
      resourceType: "subscription",
      resourceId: SUBSCRIPTION_ID,
      receivedAt: "2026-09-16T12:05:00.000Z",
    });

    const journey = await journeyForResource("WH-SEED");
    if (!journey) throw new Error("no journey");
    expect(journey.root).toEqual({
      kind: "webhook",
      id: "WH-SEED",
      label: "Webhook event",
    });
    expect(journey.steps).toEqual([]);
    expect(
      journey.events.map((event) => [event.id, event.title, event.note]),
    ).toEqual([
      [
        "WH-SEED",
        "Webhook received and verified",
        "Verified against PayPal Emulator's own signature",
      ],
      ["WH-SEED-attempt-1", "Handler rejected", "Attempt 1 of 2"],
      ["WH-SEED-attempt-2", "Handler accepted", "Attempt 2 of 2"],
    ]);
    expect(journey.events[0]?.summary).toBe(
      "This delivery is the story, and the signature over its raw body is PayPal Emulator's own.",
    );
  });
});

describe("refocusing only to a checkout the recording saw", () => {
  async function twoRootRecording(): Promise<JourneyRow> {
    const row = await startRecording("app");
    // The proxy stamps the first create's order as the focus at ingest.
    await record({
      id: "log-refocus-1",
      sessionId: row.recordingId,
      path: "/v2/checkout/orders",
      responseBody: createBody(ORDER_ID),
      refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
    });
    await record({
      id: "log-refocus-2",
      sessionId: row.recordingId,
      path: "/v2/checkout/orders",
      responseBody: createBody(OTHER_ORDER_ID),
      refs: [{ id: OTHER_ORDER_ID, kind: "order", source: "response" }],
    });
    await noteFocusOrder(row.recordingId, ORDER_ID);
    return row;
  }

  it("refuses a forged order id, so no foreign checkout's evidence is pulled in", async () => {
    const row = await twoRootRecording();
    // A real order this recording never captured exists in the store.
    await insertPayment(
      {
        kind: "order",
        id: "ORD-FOREIGN00000001",
        status: "COMPLETED",
        amount: 10,
        currency: "USD",
        customer: "",
        createdAt: "2026-09-16T09:00:00.000Z",
        intent: "CAPTURE",
      },
      "proxy",
    );

    const switched = await switchFocusAction(row.id, "ORD-FOREIGN00000001");
    expect(switched.success).toBe(false);
    const kept = await keepSeparateAction(row.id, "ORD-FOREIGN00000001");
    expect(kept.success).toBe(false);

    // The focus is untouched and no sibling was cut, so the foreign order's
    // payment is not adopted: the journey gains no payment and no deliveries
    // from an id the recording never saw.
    const open = await getJourneyRow(row.id);
    expect(open?.focusOrderId).toBe(ORDER_ID);
    expect(await listJourneyRows(50)).toHaveLength(0);
    const journey = await buildJourneyFor(open ?? row);
    expect(journey.focusOrderId).toBe(ORDER_ID);
    expect(JSON.stringify(journey)).not.toContain("ORD-FOREIGN00000001");
  });

  it("refuses an over-length id before it reaches the build", async () => {
    const row = await twoRootRecording();
    const result = await switchFocusAction(
      row.id,
      "x".repeat(MAX_SEED_ID_LENGTH + 1),
    );
    expect(result.success).toBe(false);
    expect((await getJourneyRow(row.id))?.focusOrderId).toBe(ORDER_ID);
  });

  it("accepts the other checkout the recording actually saw", async () => {
    const row = await twoRootRecording();
    const result = await switchFocusAction(row.id, OTHER_ORDER_ID);
    expect(result.success).toBe(true);
    expect((await getJourneyRow(row.id))?.focusOrderId).toBe(OTHER_ORDER_ID);
  });
});

describe("the saved list summary (Decision B)", () => {
  it("serves a saved journey from the columns stamped at save, without projecting it", async () => {
    const row = await startRecording("app");
    await record({
      id: "log-summary-create",
      sessionId: row.recordingId,
      path: "/v2/checkout/orders",
      responseBody: createBody(ORDER_ID),
      refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
    });
    await noteFocusOrder(row.recordingId, ORDER_ID);
    await saveRecording(row.id);

    const summaries = await listJourneySummaries(50);
    expect(summaries).toHaveLength(1);
    const summary = summaries[0];
    if (!summary) throw new Error("no summary");
    expect(summary.id).toBe(row.id);
    expect(summary.title).toBeTruthy();
    expect(summary.source).toBe("app");
    expect(summary.totalSteps).toBeGreaterThan(0);
    expect(summary.completedSteps).toBeLessThanOrEqual(summary.totalSteps);
    expect(["complete", "failed", "incomplete"]).toContain(summary.outcome);
  });

  it("falls back to a live build for a row saved before the summary columns existed", async () => {
    // A saved journey as an older build left it: no title, outcome or step
    // counts, only the session columns. The list builds it live rather than
    // needing a backfill migration.
    const db = await getDb();
    await db.execute({
      sql: `INSERT INTO journeys
              (id, recording_id, source, mode, status, started_at, ended_at,
               saved_at, focus_order_id)
            VALUES ('jr_legacy', 'rec_legacy', 'app', 'offline', 'saved',
                    ?, ?, ?, ?)`,
      args: [
        "2026-09-16T09:00:00.000Z",
        "2026-09-16T09:05:00.000Z",
        "2026-09-16T09:05:00.000Z",
        ORDER_ID,
      ],
    });
    await record({
      id: "log-legacy-create",
      sessionId: "rec_legacy",
      path: "/v2/checkout/orders",
      responseBody: createBody(ORDER_ID),
      refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
      createdAt: "2026-09-16T09:00:01.000Z",
    });

    logReads.mockClear();
    const summaries = await listJourneySummaries(50);
    // The build the missing columns force: this is the only row that gets one.
    expect(logReads).toHaveBeenCalledTimes(1);
    expect(summaries).toHaveLength(1);
    const summary = summaries[0];
    if (!summary) throw new Error("no summary");
    expect(summary.id).toBe("jr_legacy");
    expect(summary.title).toBeTruthy();
    expect(summary.totalSteps).toBeGreaterThan(0);
  });

  it("stamps the sibling a keep-separate cuts, so the list never rebuilds it", async () => {
    // Round 2: the sibling used to be inserted with all five summary columns
    // NULL, so every row keepSeparate and switchFocus created took the
    // pre-build fallback above and was projected live on every list render
    // for as long as it existed.
    const row = await startRecording("app");
    await record({
      id: "log-sibling-create-1",
      sessionId: row.recordingId,
      path: "/v2/checkout/orders",
      responseBody: createBody(ORDER_ID),
      refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
    });
    await record({
      id: "log-sibling-create-2",
      sessionId: row.recordingId,
      path: "/v2/checkout/orders",
      responseBody: createBody(OTHER_ORDER_ID),
      refs: [{ id: OTHER_ORDER_ID, kind: "order", source: "response" }],
    });
    await noteFocusOrder(row.recordingId, ORDER_ID);
    await keepSeparate(row.id, OTHER_ORDER_ID);

    const db = await getDb();
    const stamped = await db.execute({
      sql: `SELECT id, title, outcome, completed_steps, total_steps,
                   failed_position
              FROM journeys WHERE focus_order_id = ?`,
      args: [OTHER_ORDER_ID],
    });
    const raw = stamped.rows[0];
    if (!raw) throw new Error("sibling missing");
    expect(raw.title).not.toBeNull();
    expect(raw.outcome).not.toBeNull();
    expect(raw.completed_steps).not.toBeNull();
    expect(raw.total_steps).not.toBeNull();

    // What was stamped is what the sibling's own page projects: the amount is
    // the second checkout's, not the focused one's, and the window closed
    // before the build rather than after it.
    const sibling = (await listJourneyRows(50)).find(
      (item) => item.focusOrderId === OTHER_ORDER_ID,
    );
    if (!sibling) throw new Error("sibling row missing");
    const projected = await buildJourneyFor(sibling);
    expect(String(raw.title)).toBe(projected.title);
    expect(String(raw.outcome)).toBe(projected.outcome);
    expect(Number(raw.total_steps)).toBe(projected.steps.length);

    // Served from those columns: the list reads no recorded call for it.
    logReads.mockClear();
    const summaries = await listJourneySummaries(50);
    expect(logReads).not.toHaveBeenCalled();
    expect(summaries.map((item) => item.id)).toEqual([sibling.id]);
    const summary = summaries[0];
    if (!summary) throw new Error("no summary");
    expect(summary.title).toBe(String(raw.title));
    expect(summary.completedSteps).toBe(Number(raw.completed_steps));
  });

  it("stamps a sibling whose recorded calls the log cap already dropped", async () => {
    // The boundary a cut journey can reach: focus_order_id was stamped at
    // ingest, and the 500-row cap in lib/api-log-store.ts has since dropped
    // the create that named it, so this sibling is cut with no evidence at
    // all. It still carries a summary, because a NULL one would put it in
    // the fallback forever.
    const row = await startRecording("app");
    await record({
      id: "log-capped-create",
      sessionId: row.recordingId,
      path: "/v2/checkout/orders",
      responseBody: createBody(ORDER_ID),
      refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
    });
    await noteFocusOrder(row.recordingId, ORDER_ID);
    await record({
      id: "log-capped-create-2",
      sessionId: row.recordingId,
      path: "/v2/checkout/orders",
      responseBody: createBody(OTHER_ORDER_ID),
      refs: [{ id: OTHER_ORDER_ID, kind: "order", source: "response" }],
    });
    const db = await getDb();
    await db.execute({
      sql: `DELETE FROM api_log_resources WHERE log_id = ?`,
      args: ["log-capped-create"],
    });
    await db.execute({
      sql: `DELETE FROM api_logs WHERE id = ?`,
      args: ["log-capped-create"],
    });

    // Switching focus cuts the abandoned checkout, evidence or none.
    await switchFocus(row.id, OTHER_ORDER_ID);

    const stamped = await db.execute({
      sql: `SELECT id, title, outcome, completed_steps, total_steps
              FROM journeys WHERE focus_order_id = ?`,
      args: [ORDER_ID],
    });
    const raw = stamped.rows[0];
    if (!raw) throw new Error("cut sibling missing");
    // No recorded body named an amount, so the title says so rather than
    // borrowing the other checkout's money.
    expect(String(raw.title)).toContain("unknown");
    expect(raw.outcome).not.toBeNull();
    expect(Number(raw.total_steps)).toBeGreaterThan(0);

    logReads.mockClear();
    const summaries = await listJourneySummaries(50);
    expect(logReads).not.toHaveBeenCalled();
    expect(summaries).toHaveLength(1);
    const summary = summaries[0];
    if (!summary) throw new Error("no summary");
    expect(summary.title).toBe(String(raw.title));
    expect(summary.totalSteps).toBe(Number(raw.total_steps));
  });
});
