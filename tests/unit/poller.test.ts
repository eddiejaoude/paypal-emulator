/**
 * Poll-mode webhook relay tests (lib/poller.ts), with every dependency
 * mocked: PayPal fetches, the event store, forwarding, and processing.
 * The three dedup layers, the watermark, error handling, and stop/races are
 * all pinned here — polled events must never be forwarded twice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  hasCredentials: vi.fn(() => true),
  isOffline: vi.fn(async () => false),
  getForwardUrl: vi.fn(() => "http://localhost:3000/hook"),
  getPayPalToken: vi.fn(async () => "TOKEN"),
  fetchPayPalWebhookEventsRaw: vi.fn(
    async (
      _token: string,
      _startTime?: string,
    ): Promise<
      Array<{
        id: string;
        eventType: string;
        createTime: string;
        body: Record<string, unknown>;
      }>
    > => [],
  ),
  addEventIfNew: vi.fn(async (_event: Record<string, unknown>) => true),
  addAttempt: vi.fn(async (_id: string, _attempt: unknown) => undefined),
  setProcessed: vi.fn(async (_id: string, _applied: boolean) => undefined),
  hasEventWithPayloadId: vi.fn(async (_eventId: string) => false),
  forwardToApp: vi.fn(
    async (_url: string, _headers: Record<string, string>, _body: string) => ({
      ok: true,
      status: 200,
      attempt: {
        timestamp: "t",
        targetUrl: "http://localhost:3000/hook",
        status: 200,
        latencyMs: 5,
      },
    }),
  ),
  buildForwardHeaders: vi.fn(
    (source: Record<string, string>, extra: Record<string, string> = {}) => ({
      "content-type": "application/json",
      ...source,
      ...extra,
    }),
  ),
  processWebhookEvent: vi.fn(async (_type: string, _body: string) => undefined),
  emit: vi.fn(),
}));

vi.mock("@/lib/env", () => ({
  hasCredentials: hoisted.hasCredentials,
  isOffline: hoisted.isOffline,
  getForwardUrl: hoisted.getForwardUrl,
}));
vi.mock("@/lib/paypal-api", () => ({
  getPayPalToken: hoisted.getPayPalToken,
  fetchPayPalWebhookEventsRaw: hoisted.fetchPayPalWebhookEventsRaw,
}));
vi.mock("@/lib/webhook-store", () => ({
  addEventIfNew: hoisted.addEventIfNew,
  addAttempt: hoisted.addAttempt,
  setProcessed: hoisted.setProcessed,
  hasEventWithPayloadId: hoisted.hasEventWithPayloadId,
}));
vi.mock("@/lib/forward", () => ({
  forwardToApp: hoisted.forwardToApp,
  buildForwardHeaders: hoisted.buildForwardHeaders,
}));
vi.mock("@/lib/webhook-processing", () => ({
  processWebhookEvent: hoisted.processWebhookEvent,
}));
vi.mock("@/lib/event-bus", () => ({
  eventBus: { emit: hoisted.emit },
  WEBHOOK_RECEIVED: "webhook-received",
}));

import { getPollerState, startPolling, stopPolling } from "@/lib/poller";
// Deliberately NOT mocked: the real signing contract, so these tests prove
// polled forwards carry signatures the proxy/emulator will actually accept.
import {
  signWebhookDelivery,
  POLL_TRANSMISSION_PREFIX,
} from "@/lib/emulator/signature";

const flush = () => vi.advanceTimersByTimeAsync(0);

function envelope(id: string, offsetMs = 1_000) {
  const createTime = new Date(Date.now() + offsetMs).toISOString();
  return {
    id,
    eventType: "PAYMENT.CAPTURE.COMPLETED",
    createTime,
    body: { id, event_type: "PAYMENT.CAPTURE.COMPLETED", resource: {} },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  hoisted.hasCredentials.mockReturnValue(true);
  hoisted.isOffline.mockResolvedValue(false);
  hoisted.getForwardUrl.mockReturnValue("http://localhost:3000/hook");
  hoisted.fetchPayPalWebhookEventsRaw.mockResolvedValue([]);
  hoisted.addEventIfNew.mockResolvedValue(true);
  hoisted.hasEventWithPayloadId.mockResolvedValue(false);
  hoisted.forwardToApp.mockResolvedValue({
    ok: true,
    status: 200,
    attempt: {
      timestamp: "t",
      targetUrl: "http://localhost:3000/hook",
      status: 200,
      latencyMs: 5,
    },
  });
  delete process.env.STUDIO_POLL_INTERVAL_MS;
  delete (globalThis as { __studioPoller?: unknown }).__studioPoller;
});

afterEach(() => {
  stopPolling();
  vi.useRealTimers();
});

describe("start guards", () => {
  it("refuses to start without credentials", async () => {
    hoisted.hasCredentials.mockReturnValue(false);
    const state = await startPolling();
    expect(state.active).toBe(false);
    expect(state.lastError).toMatch(/PAYPAL_CLIENT_ID/);
    expect(hoisted.fetchPayPalWebhookEventsRaw).not.toHaveBeenCalled();
  });

  it("refuses to start in offline mode", async () => {
    hoisted.isOffline.mockResolvedValue(true);
    const state = await startPolling();
    expect(state.active).toBe(false);
    expect(state.lastError).toMatch(/online-only/);
  });

  it("respects and clamps STUDIO_POLL_INTERVAL_MS", async () => {
    process.env.STUDIO_POLL_INTERVAL_MS = "2500";
    expect((await startPolling()).intervalMs).toBe(2_500);
    stopPolling();
    process.env.STUDIO_POLL_INTERVAL_MS = "50";
    expect((await startPolling()).intervalMs).toBe(2_000); // floor
  });
});

describe("relaying", () => {
  it("stores, forwards, and processes new events oldest-first", async () => {
    const older = envelope("WH-OLD", 1_000);
    const newer = envelope("WH-NEW", 2_000);
    // API returns newest first — the poller must flip the order
    hoisted.fetchPayPalWebhookEventsRaw.mockResolvedValueOnce([newer, older]);

    await startPolling();
    await flush();

    const storedIds = hoisted.addEventIfNew.mock.calls.map(
      (c) => (c[0] as { id: string }).id,
    );
    expect(storedIds).toEqual(["WH-OLD", "WH-NEW"]);

    // Stored with poll provenance
    const first = hoisted.addEventIfNew.mock.calls[0][0] as {
      verification: string;
      rawBody: string;
      forwardBlockReason: string | null;
      processed: boolean;
      origin: string;
    };
    expect(first.verification).toBe("polled");
    expect(JSON.parse(first.rawBody).id).toBe("WH-OLD");
    // Polled events pass the forward policy — nothing to block, so no reason
    // is recorded, and they are forwarded below.
    expect(first.forwardBlockReason).toBeNull();
    // "Processed" is recorded separately from "forwarded", and always as an
    // explicit true/false — never left at the NULL that means "unknown".
    expect(first.processed).toBe(false);
    expect(first.origin).toBe("local");
    expect(hoisted.setProcessed).toHaveBeenCalledWith("WH-OLD", true);

    // Forwarded with the honest signature marker
    expect(hoisted.forwardToApp).toHaveBeenCalledTimes(2);
    const headers = hoisted.forwardToApp.mock.calls[0][1] as Record<
      string,
      string
    >;
    expect(headers["x-studio-signature-verification"]).toBe("polled");

    // ...and a VALID Studio signature over the exact forwarded body, so a
    // handler verifying through Studio's proxy/emulator gets SUCCESS.
    const forwardedBody = hoisted.forwardToApp.mock.calls[0][2] as string;
    expect(headers["paypal-transmission-id"]).toBe(
      `${POLL_TRANSMISSION_PREFIX}WH-OLD`,
    );
    expect(headers["paypal-transmission-sig"]).toBe(
      signWebhookDelivery(
        headers["paypal-transmission-id"],
        headers["paypal-transmission-time"],
        forwardedBody,
      ),
    );
    // The signed headers are stored on the event, so UI retries re-forward
    // the identical verifiable delivery.
    const storedHeaders = (
      hoisted.addEventIfNew.mock.calls[0][0] as {
        headers: Record<string, string>;
      }
    ).headers;
    expect(storedHeaders["paypal-transmission-sig"]).toBe(
      headers["paypal-transmission-sig"],
    );
    expect(hoisted.processWebhookEvent).toHaveBeenCalledTimes(2);
    expect(hoisted.emit).toHaveBeenCalledTimes(2);

    const state = getPollerState();
    expect(state).toMatchObject({
      active: true,
      eventsSeen: 2,
      eventsForwarded: 2,
      lastError: null,
    });
    expect(state.lastPollAt).not.toBeNull();
  });

  it("dedup layer 1: a re-fetched event id is never re-forwarded", async () => {
    const ev = envelope("WH-1");
    hoisted.fetchPayPalWebhookEventsRaw.mockResolvedValue([ev]);
    // First insert succeeds; the DB rejects every replay
    hoisted.addEventIfNew.mockResolvedValueOnce(true).mockResolvedValue(false);

    await startPolling();
    await flush();
    await vi.advanceTimersByTimeAsync(10_000); // second poll
    await vi.advanceTimersByTimeAsync(10_000); // third poll

    expect(hoisted.forwardToApp).toHaveBeenCalledTimes(1);
    expect(getPollerState().eventsSeen).toBe(1);
  });

  it("dedup layer 3: an event already received via the tunnel is skipped", async () => {
    hoisted.fetchPayPalWebhookEventsRaw.mockResolvedValueOnce([
      envelope("WH-TUNNELED"),
    ]);
    hoisted.hasEventWithPayloadId.mockResolvedValue(true);

    await startPolling();
    await flush();

    expect(hoisted.addEventIfNew).not.toHaveBeenCalled();
    expect(hoisted.forwardToApp).not.toHaveBeenCalled();
    expect(getPollerState().eventsSeen).toBe(0);
  });

  it("skips events created before the session (beyond the overlap)", async () => {
    hoisted.fetchPayPalWebhookEventsRaw.mockResolvedValueOnce([
      envelope("WH-ANCIENT", -3_600_000), // an hour old
    ]);

    await startPolling();
    await flush();

    expect(hoisted.addEventIfNew).not.toHaveBeenCalled();
  });

  it("counts a rejected forward as seen but not forwarded", async () => {
    hoisted.fetchPayPalWebhookEventsRaw.mockResolvedValueOnce([
      envelope("WH-1"),
    ]);
    hoisted.forwardToApp.mockResolvedValueOnce({
      ok: false,
      status: 500,
      attempt: {
        timestamp: "t",
        targetUrl: "http://localhost:3000/hook",
        status: 500,
        latencyMs: 5,
      },
    });

    await startPolling();
    await flush();

    expect(getPollerState()).toMatchObject({
      eventsSeen: 1,
      eventsForwarded: 0,
    });
    expect(hoisted.addAttempt).toHaveBeenCalledTimes(1);
  });

  it("still stores and processes when no forward URL is configured", async () => {
    hoisted.getForwardUrl.mockReturnValue("");
    hoisted.fetchPayPalWebhookEventsRaw.mockResolvedValueOnce([
      envelope("WH-1"),
    ]);

    await startPolling();
    await flush();

    expect(hoisted.forwardToApp).not.toHaveBeenCalled();
    expect(hoisted.processWebhookEvent).toHaveBeenCalledTimes(1);
    expect(getPollerState().eventsSeen).toBe(1);
  });

  it("advances the fetch window as newer events are seen", async () => {
    const ev = envelope("WH-1", 5_000);
    hoisted.fetchPayPalWebhookEventsRaw
      .mockResolvedValueOnce([ev])
      .mockResolvedValue([]);

    await startPolling();
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);

    const calls = hoisted.fetchPayPalWebhookEventsRaw.mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(2);
    const secondStart = Date.parse(calls[1][1] as string);
    expect(secondStart).toBe(Date.parse(ev.createTime) - 60_000);
  });
});

describe("errors and stopping", () => {
  it("records a poll failure and keeps polling", async () => {
    hoisted.fetchPayPalWebhookEventsRaw
      .mockRejectedValueOnce(new Error("PayPal 503"))
      .mockResolvedValue([]);

    await startPolling();
    await flush();
    expect(getPollerState()).toMatchObject({
      active: true,
      lastError: "PayPal 503",
    });

    await vi.advanceTimersByTimeAsync(10_000); // next tick retries
    expect(hoisted.fetchPayPalWebhookEventsRaw).toHaveBeenCalledTimes(2);
    expect(getPollerState().lastError).toBeNull();
  });

  it("stop cancels the loop and resets state", async () => {
    await startPolling();
    await flush();
    expect(hoisted.fetchPayPalWebhookEventsRaw).toHaveBeenCalledTimes(1);

    stopPolling();
    expect(getPollerState()).toMatchObject({ active: false, eventsSeen: 0 });

    await vi.advanceTimersByTimeAsync(600_000);
    expect(hoisted.fetchPayPalWebhookEventsRaw).toHaveBeenCalledTimes(1);
  });

  it("a poll resolving after stop is discarded", async () => {
    let release: (v: Array<never>) => void = () => undefined;
    hoisted.fetchPayPalWebhookEventsRaw.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );

    await startPolling();
    stopPolling();
    release([]); // the in-flight fetch settles after stop
    await flush();

    expect(getPollerState().active).toBe(false);
    expect(getPollerState().lastPollAt).toBeNull(); // stale result discarded
  });
});
