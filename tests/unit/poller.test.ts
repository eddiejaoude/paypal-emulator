/**
 * Poll-mode webhook relay tests (lib/poller.ts), with every dependency
 * mocked: PayPal fetches, the event store, forwarding, and processing.
 * The three dedup layers, the watermark, error handling, and stop/races are
 * all pinned here — polled events must never be forwarded twice.
 *
 * Pagination, the persisted cursor and the failure backoff are covered
 * end-to-end: the "windows and cursor" block swaps the stubbed fetcher for
 * the REAL fetchPayPalWebhookEventsRaw over a canned HATEOAS transport, so
 * "the whole window is delivered" is proved through the actual `next`-link
 * loop rather than a hand-fed array.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as PayPalApiModule from "@/lib/paypal-api";
import type * as PayPalHttpModule from "@/lib/paypal-http";
import { at, key } from "../support/at";

const hoisted = vi.hoisted(() => ({
  hasStoredCredentials: vi.fn(() => true),
  activeProfileIdSync: vi.fn((): string | null => null),
  isOffline: vi.fn(async () => false),
  getApiBase: vi.fn(async () => "https://api-m.sandbox.paypal.com"),
  getForwardUrl: vi.fn(() => "http://localhost:3000/hook"),
  /** The shared config store, standing in for .paypal-emulator/state.json. */
  config: new Map<string, string>(),
  paypalRequest: vi.fn(),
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
  setProcessed: vi.fn(async (_id: string, _record: ProcessRecord) => undefined),
  hasEventWithPayloadId: vi.fn(async (_eventId: string) => false),
  // Annotated with the shape lib/forward publishes, not the shape of this
  // literal: `status` is nullable there (a transport error has no status),
  // and a mock inferred as `number` cannot be handed a real ForwardResult.
  forwardToApp: vi.fn(
    async (
      _url: string,
      _headers: Record<string, string>,
      _body: string,
    ): Promise<ForwardResult> => ({
      ok: true,
      status: 200,
      timedOut: false,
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
  processWebhookEvent: vi.fn(
    async (_type: string, _body: string): Promise<ProcessOutcome> => ({
      outcome: "applied",
    }),
  ),
  emit: vi.fn(),
}));
vi.mock("@/lib/env", () => ({
  isOffline: hoisted.isOffline,
  getForwardUrl: hoisted.getForwardUrl,
  // The real lib/paypal-api and lib/paypal-http (imported for the pagination
  // and Retry-After tests) pull this in at module load.
  getApiBase: hoisted.getApiBase,
}));
// "Can PayPal Emulator go online at all?" is a state read now, not an env read. Only
// `hasStoredCredentials` is exercised; the rest are here because the real
// lib/credential-profiles — which is where the refusal message the poller
// prints comes from — imports them at module load.
vi.mock("@/lib/state-store", () => ({
  hasStoredCredentials: hoisted.hasStoredCredentials,
  sandboxSnapshotActive: () => false,
  // Hoisted, not inline: the cursor key and the anchor are per profile, so
  // the switch tests have to be able to change who is active mid-tick.
  activeProfileIdSync: hoisted.activeProfileIdSync,
  readCredentialProfiles: vi.fn(() => []),
  setConfig: vi.fn(async () => undefined),
  ACTIVE_PROFILE_KEY: "active_credential_profile",
  CREDENTIAL_PROFILES_KEY: "credential_profiles",
  // A poll tick resolves its environment ONCE and writes every row of that
  // tick into it: the events it stores belong to the profile whose token
  // fetched them, not to whichever profile is active by the time the write
  // lands. Mocked to a fixed value here because this file mocks the stores
  // away entirely — the file-level proof is in sync-env-pinning.test.ts.
  resolveDbEnv: vi.fn(() => "offline"),
}));
// The env pin is a real AsyncLocalStorage in lib/db; here it only has to run
// the callback, since no store this file mocks reads a database.
vi.mock("@/lib/db", () => ({
  withDbEnv: <T>(_env: unknown, fn: () => T): T => fn(),
}));
// Everything but the transport is real, so the poller narrows on the same
// PayPalApiError class the tests construct.
vi.mock("@/lib/paypal-http", async (importOriginal) => ({
  ...(await importOriginal<typeof PayPalHttpModule>()),
  paypalRequest: hoisted.paypalRequest,
}));
vi.mock("@/lib/sync-store", () => ({
  getConfig: vi.fn(
    async (key: string, defaultValue: string) =>
      hoisted.config.get(key) ?? defaultValue,
  ),
  setConfig: vi.fn(async (key: string, value: string) => {
    hoisted.config.set(key, value);
  }),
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
  emitTransfer: vi.fn((event: unknown) =>
    hoisted.emit("paypal-emulator-transfer", event),
  ),
  eventBus: { emit: hoisted.emit },
  WEBHOOK_RECEIVED: "webhook-received",
}));

import {
  getPollerState,
  reanchorPolling,
  startPolling,
  stopPolling,
} from "@/lib/poller";
// The real constant, not a copy: the message the poller shows and the one
// the header "+" button's empty state shows are required to be the same
// string, and a copy here would let them drift apart silently.
import { NO_SANDBOX_CREDENTIALS_MESSAGE } from "@/lib/credential-profiles";
// The shape the mocked forwarder answers with, from the module that owns it:
// the switch test hands one back by hand to hold a tick mid-forward.
import type { ForwardResult } from "@/lib/forward";
import type { ProcessOutcome, ProcessRecord } from "@/lib/webhook-policy";
// The transport is stubbed above, but the error class is the real one, so a
// 429 raised here is exactly what the poller narrows on.
import { PayPalApiError } from "@/lib/paypal-http";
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
  hoisted.hasStoredCredentials.mockReturnValue(true);
  hoisted.activeProfileIdSync.mockReturnValue(null);
  hoisted.isOffline.mockResolvedValue(false);
  hoisted.getForwardUrl.mockReturnValue("http://localhost:3000/hook");
  hoisted.fetchPayPalWebhookEventsRaw.mockResolvedValue([]);
  hoisted.addEventIfNew.mockResolvedValue(true);
  hoisted.hasEventWithPayloadId.mockResolvedValue(false);
  hoisted.forwardToApp.mockResolvedValue({
    ok: true,
    status: 200,
    timedOut: false,
    attempt: {
      timestamp: "t",
      targetUrl: "http://localhost:3000/hook",
      status: 200,
      latencyMs: 5,
    },
  });
  delete process.env.PAYPAL_EMULATOR_POLL_INTERVAL_MS;
  // A fresh "disk": no persisted cursor unless a test writes one.
  hoisted.config.clear();
  delete (globalThis as { __paypalEmulatorPoller?: unknown })
    .__paypalEmulatorPoller;
});

afterEach(() => {
  stopPolling();
  vi.useRealTimers();
});

describe("start guards", () => {
  it("refuses to start with no sandbox profile saved", async () => {
    hoisted.hasStoredCredentials.mockReturnValue(false);
    const state = await startPolling();
    expect(state.active).toBe(false);
    // The one shared refusal, verbatim: the poller must not invent its own
    // wording for "there is nothing to authenticate as".
    expect(state.lastError).toBe(NO_SANDBOX_CREDENTIALS_MESSAGE);
    expect(hoisted.fetchPayPalWebhookEventsRaw).not.toHaveBeenCalled();
  });

  it("refuses to start in offline mode", async () => {
    hoisted.isOffline.mockResolvedValue(true);
    const state = await startPolling();
    expect(state.active).toBe(false);
    expect(state.lastError).toMatch(/online-only/);
  });

  it("respects and clamps PAYPAL_EMULATOR_POLL_INTERVAL_MS", async () => {
    process.env.PAYPAL_EMULATOR_POLL_INTERVAL_MS = "2500";
    expect((await startPolling()).intervalMs).toBe(2_500);
    stopPolling();
    process.env.PAYPAL_EMULATOR_POLL_INTERVAL_MS = "50";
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
    const first = at(hoisted.addEventIfNew.mock.calls, 0)[0] as {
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
    expect(hoisted.setProcessed).toHaveBeenCalledWith("WH-OLD", {
      outcome: "applied",
    });

    // Forwarded with the honest signature marker
    expect(hoisted.forwardToApp).toHaveBeenCalledTimes(2);
    const headers = at(hoisted.forwardToApp.mock.calls, 0)[1] as Record<
      string,
      string
    >;
    expect(headers["x-paypal-emulator-signature-verification"]).toBe("polled");

    // ...and a VALID PayPal Emulator signature over the exact forwarded body, so a
    // handler verifying through PayPal Emulator's proxy/emulator gets SUCCESS.
    const forwardedBody = at(hoisted.forwardToApp.mock.calls, 0)[2] as string;
    expect(headers["paypal-transmission-id"]).toBe(
      `${POLL_TRANSMISSION_PREFIX}WH-OLD`,
    );
    expect(headers["paypal-transmission-sig"]).toBe(
      signWebhookDelivery(
        key(headers, "paypal-transmission-id"),
        key(headers, "paypal-transmission-time"),
        forwardedBody,
      ),
    );
    // The signed headers are stored on the event, so UI retries re-forward
    // the identical verifiable delivery.
    const storedHeaders = (
      at(hoisted.addEventIfNew.mock.calls, 0)[0] as {
        headers: Record<string, string>;
      }
    ).headers;
    expect(storedHeaders["paypal-transmission-sig"]).toBe(
      headers["paypal-transmission-sig"],
    );
    expect(hoisted.processWebhookEvent).toHaveBeenCalledTimes(2);
    expect(hoisted.emit).toHaveBeenCalledTimes(4);
    expect(
      hoisted.emit.mock.calls.filter(([name]) => name === "webhook-received"),
    ).toHaveLength(2);
    expect(
      hoisted.emit.mock.calls.filter(
        ([name]) => name === "paypal-emulator-transfer",
      ),
    ).toHaveLength(2);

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
      timedOut: false,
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
    expect(hoisted.emit).toHaveBeenCalledWith("paypal-emulator-transfer", {
      kind: "webhook",
      direction: "inbound",
      outcome: "ok",
    });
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

  it("poll tick logs the event id and type when processing throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const ev = envelope("WH-THROWS");
    hoisted.fetchPayPalWebhookEventsRaw.mockResolvedValueOnce([ev]);
    hoisted.processWebhookEvent.mockRejectedValueOnce(
      new Error("SQLITE_BUSY: database is locked"),
    );
    try {
      await startPolling();
      await flush();

      const failures = warn.mock.calls.filter(
        ([message]) =>
          message === "[paypal-emulator] webhook processing failed",
      );
      expect(failures).toHaveLength(1);
      const [, ids, error] = at(failures, 0);
      expect(ids).toEqual({
        rowId: "WH-THROWS",
        eventType: "PAYMENT.CAPTURE.COMPLETED",
      });
      expect(error).toBeInstanceOf(Error);
      // The ids and the error, never the body PayPal sent.
      const rawBody = at(hoisted.addEventIfNew.mock.calls, 0)[0].rawBody;
      expect(JSON.stringify(at(failures, 0))).not.toContain(String(rawBody));
      expect(hoisted.setProcessed).toHaveBeenCalledWith("WH-THROWS", {
        outcome: "failed",
      });
      expect(getPollerState()).toMatchObject({
        eventsSeen: 1,
        lastError: null,
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("poll tick logs when recording the outcome fails, and keeps relaying", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    hoisted.fetchPayPalWebhookEventsRaw.mockResolvedValueOnce([
      envelope("WH-UNRECORDED", 1_000),
      envelope("WH-NEXT", 2_000),
    ]);
    hoisted.setProcessed.mockRejectedValueOnce(new Error("disk I/O error"));
    try {
      await startPolling();
      await flush();

      const unrecorded = warn.mock.calls.filter(
        ([message]) =>
          message ===
          "[paypal-emulator] could not record webhook processing outcome",
      );
      expect(unrecorded).toHaveLength(1);
      expect(at(unrecorded, 0)[1]).toEqual({ rowId: "WH-UNRECORDED" });
      // The loop went on to the next event.
      expect(hoisted.setProcessed).toHaveBeenLastCalledWith("WH-NEXT", {
        outcome: "applied",
      });
      expect(getPollerState().eventsSeen).toBe(2);
    } finally {
      warn.mockRestore();
    }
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
    const secondStart = Date.parse(at(calls, 1)[1] as string);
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

    // The retry waits out the backoff (2 × the 10s interval), not the
    // interval — hammering a failing API is what earns a rate limit.
    await vi.advanceTimersByTimeAsync(20_000);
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

/**
 * A window of `count` events inside the poller's 60s overlap, oldest first
 * and 400ms apart, in the shape /v1/notifications/webhooks-events returns.
 */
function windowEvents(count: number): Array<Record<string, unknown>> {
  const base = Date.now() - 59_000;
  return Array.from({ length: count }, (_unused, i) => ({
    id: `WH-PAGE-${String(i).padStart(3, "0")}`,
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    create_time: new Date(base + i * 400).toISOString(),
    resource_type: "capture",
    resource: { id: `CAP-${i}` },
  }));
}

/**
 * Serve `events` 50 at a time, paginated the way PayPal does it: no
 * page/total_pages, just an ABSOLUTE `links[rel="next"]` href carrying
 * move_to/index_id, until there is nothing left to offer.
 */
function serveHateoasPages(events: Array<Record<string, unknown>>): void {
  hoisted.paypalRequest.mockImplementation(async (path: string) => {
    const from = Number(
      new URLSearchParams(path.slice(path.indexOf("?") + 1)).get("index_id") ??
        "0",
    );
    const page = events.slice(from, from + 50);
    const nextFrom = from + 50;
    const links: Array<{ rel: string; href: string }> = [
      { rel: "self", href: `https://api-m.sandbox.paypal.com${path}` },
    ];
    if (nextFrom < events.length) {
      links.push({
        rel: "next",
        href:
          `https://api-m.sandbox.paypal.com/v1/notifications/webhooks-events` +
          `?page_size=50&move_to=next&index_id=${nextFrom}`,
      });
    }
    return {
      status: 200,
      data: { events: page, count: page.length, links },
      rawText: "",
      debugId: null,
    };
  });
}

/** The real fetcher, driven by the stubbed transport above. */
async function useRealFetcher(): Promise<void> {
  const actual =
    await vi.importActual<typeof PayPalApiModule>("@/lib/paypal-api");
  hoisted.fetchPayPalWebhookEventsRaw.mockImplementation(
    actual.fetchPayPalWebhookEventsRaw,
  );
}

describe("windows, pagination and the persisted cursor", () => {
  it("delivers a 120-event window in full and in order, across three pages", async () => {
    const events = windowEvents(120);
    serveHateoasPages(events);
    await useRealFetcher();

    await startPolling();
    await flush();

    // Three requests: page 1 from the built query, then two `next` hops.
    const paths = hoisted.paypalRequest.mock.calls.map((c) => String(c[0]));
    expect(paths).toHaveLength(3);
    // PayPal's next href is absolute; paypalRequest prepends the API base, so
    // only the path may be handed on.
    for (const path of paths) {
      expect(path.startsWith("/v1/notifications/webhooks-events?")).toBe(true);
    }

    // Every event reached the store, oldest first — nothing dropped at a
    // page boundary, nothing reordered.
    const storedIds = hoisted.addEventIfNew.mock.calls.map((c) => c[0].id);
    expect(storedIds).toEqual(events.map((e) => e.id));
    expect(getPollerState()).toMatchObject({
      eventsSeen: 120,
      eventsForwarded: 120,
      lastError: null,
    });

    // The whole window was consumed, so the watermark advanced to this
    // poll's own anchor (every event in it is older) and was written
    // through to the config store, under the one cursor key there is.
    expect(Number(hoisted.config.get("poll_cursor:sandbox"))).toBe(Date.now());
    expect(Date.parse(String(at(events, 119).create_time))).toBeLessThan(
      Date.now(),
    );
  });

  it("warns and keeps going instead of truncating silently past the page cap", async () => {
    // 21 pages offered, cap is 20: the events fetched are still relayed, but
    // a short window must never pass for a complete one in the log.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    serveHateoasPages(windowEvents(1_100));
    await useRealFetcher();

    await startPolling();
    await flush();

    expect(hoisted.paypalRequest).toHaveBeenCalledTimes(20);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("stopped after 20 pages"),
    );
    warn.mockRestore();
  });

  it.each([
    "mailto:evil.example/v1/notifications/webhooks-events",
    "urn:evil.example/v1/x",
    "data:text/plain,evil.example/v1/x",
  ])(
    "stops paginating, loudly, rather than pass on a next href that leaves the base: %s",
    async (href) => {
      // A non-special scheme keeps the rest of the href in the pathname with
      // NO leading slash, so `evil.example/v1/x` used to be concatenated
      // straight onto the API base and dialled as
      // `api-m.sandbox.paypal.comevil.example` — a registrable host, handed
      // the sandbox bearer token once per page (#274 security review). The
      // href comes from the response body of whatever host PayPal Emulator is
      // configured to talk to, which is the only reason this is Low.
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      hoisted.paypalRequest.mockImplementation(async () => ({
        status: 200,
        data: {
          events: windowEvents(1),
          count: 1,
          links: [{ rel: "next", href }],
        },
        rawText: "",
        debugId: null,
      }));
      await useRealFetcher();

      await startPolling();
      await flush();

      // One request, built by PayPal Emulator: pagination ended instead of following
      // the href. A regression here loops to the 20-page cap on the same
      // poisoned link, so the count is the assertion that fails.
      const paths = hoisted.paypalRequest.mock.calls.map((c) => String(c[0]));
      expect(paths).toHaveLength(1);
      expect(paths[0]?.startsWith("/v1/notifications/webhooks-events?")).toBe(
        true,
      );
      expect(paths.join()).not.toContain("evil.example");

      // And it is not silent. Refusing the link truncates the window while
      // the poller advances its watermark past the pages behind it, so a
      // poisoned page that dropped events with no log would be a data loss
      // nobody could explain — the page cap warns for the same reason.
      const scheme = `${href.slice(0, href.indexOf(":") + 1)}`;
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `refused a next link with a "${scheme}" scheme`,
        ),
      );
      warn.mockRestore();
    },
  );

  it("stops paginating, loudly, on a next href that is not a URL at all", async () => {
    // `http://[` is an authority the parser rejects outright rather than a
    // scheme it accepts and leaves in the pathname, so it takes the other
    // refusal branch — and drops the rest of the window just the same.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    hoisted.paypalRequest.mockImplementation(async () => ({
      status: 200,
      data: {
        events: windowEvents(1),
        count: 1,
        links: [{ rel: "next", href: "http://[" }],
      },
      rawText: "",
      debugId: null,
    }));
    await useRealFetcher();

    await startPolling();
    await flush();

    expect(hoisted.paypalRequest).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("refused a next link that does not parse"),
    );
    warn.mockRestore();
  });

  it("resumes from the persisted cursor after a restart", async () => {
    serveHateoasPages(windowEvents(1));
    await useRealFetcher();

    await startPolling();
    await flush();
    const cursor = Number(hoisted.config.get("poll_cursor:sandbox"));
    expect(cursor).toBe(Date.now());

    // PayPal Emulator is down for an hour: the module global goes away, the config
    // store (a file on disk in production) does not.
    stopPolling();
    delete (globalThis as { __paypalEmulatorPoller?: unknown })
      .__paypalEmulatorPoller;
    hoisted.paypalRequest.mockClear();
    vi.setSystemTime(Date.now() + 3_600_000);

    await startPolling();
    await flush();

    // The new session picks the window up at the persisted watermark minus
    // the overlap — an hour back, not at "now", so events created while
    // PayPal Emulator was down are still relayed.
    const path = String(at(hoisted.paypalRequest.mock.calls, 0)[0]);
    const startTime = new URLSearchParams(
      path.slice(path.indexOf("?") + 1),
    ).get("start_time");
    expect(Date.parse(String(startTime))).toBe(cursor - 60_000);
    expect(Date.parse(String(startTime))).toBeLessThan(Date.now() - 3_600_000);
  });

  it("clamps a stale cursor to PayPal's 30-day history window", async () => {
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1_000;
    hoisted.config.set(
      "poll_cursor:sandbox",
      String(Date.now() - thirtyDaysMs * 4),
    );

    await startPolling();
    await flush();

    const startTime = String(
      at(hoisted.fetchPayPalWebhookEventsRaw.mock.calls, 0)[1],
    );
    expect(Date.parse(startTime)).toBe(Date.now() - thirtyDaysMs - 60_000);
  });

  it("leaves the cursor alone when the window failed to load", async () => {
    hoisted.config.set("poll_cursor:sandbox", String(Date.now() - 5_000));
    hoisted.fetchPayPalWebhookEventsRaw.mockRejectedValue(
      new Error("PayPal 503"),
    );

    await startPolling();
    await flush();

    expect(hoisted.config.get("poll_cursor:sandbox")).toBe(
      String(Date.now() - 5_000),
    );
  });
});

describe("backoff", () => {
  /** A 429 exactly as paypalRequest raises it, Retry-After included. */
  function rateLimited(retryAfterMs: number | null): PayPalApiError {
    return new PayPalApiError({
      method: "GET",
      path: "/v1/notifications/webhooks-events",
      status: 429,
      body: { name: "RATE_LIMIT_REACHED" },
      debugId: null,
      retryAfterMs,
    });
  }

  it("grows the delay on repeated 429s and resets it on success", async () => {
    hoisted.fetchPayPalWebhookEventsRaw
      .mockRejectedValueOnce(rateLimited(1_000))
      .mockRejectedValueOnce(rateLimited(1_000))
      .mockResolvedValue([]);

    await startPolling();
    await flush();
    expect(getPollerState()).toMatchObject({
      consecutiveFailures: 1,
      backoffMs: 20_000,
    });

    // Nothing at the configured interval — the backoff is what schedules now.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hoisted.fetchPayPalWebhookEventsRaw).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(hoisted.fetchPayPalWebhookEventsRaw).toHaveBeenCalledTimes(2);
    expect(getPollerState()).toMatchObject({
      consecutiveFailures: 2,
      backoffMs: 40_000,
    });

    await vi.advanceTimersByTimeAsync(40_000);
    expect(hoisted.fetchPayPalWebhookEventsRaw).toHaveBeenCalledTimes(3);
    expect(getPollerState()).toMatchObject({
      consecutiveFailures: 0,
      backoffMs: 0,
      lastError: null,
    });

    // ...and the configured interval is back in force.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hoisted.fetchPayPalWebhookEventsRaw).toHaveBeenCalledTimes(4);
  });

  it("never retries sooner than PayPal's Retry-After", async () => {
    hoisted.fetchPayPalWebhookEventsRaw
      .mockRejectedValueOnce(rateLimited(45_000))
      .mockResolvedValue([]);

    await startPolling();
    await flush();
    // 45s beats the 20s the exponential asked for.
    expect(getPollerState().backoffMs).toBe(45_000);

    await vi.advanceTimersByTimeAsync(44_000);
    expect(hoisted.fetchPayPalWebhookEventsRaw).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hoisted.fetchPayPalWebhookEventsRaw).toHaveBeenCalledTimes(2);
  });

  it("caps the delay at a minute, however long the outage lasts", async () => {
    hoisted.fetchPayPalWebhookEventsRaw.mockRejectedValue(rateLimited(600_000));

    await startPolling();
    await flush();
    expect(getPollerState().backoffMs).toBe(60_000);

    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(getPollerState().backoffMs).toBe(60_000);
    expect(getPollerState().consecutiveFailures).toBe(6);
  });
});

/**
 * What has to happen to the RUNNING relay when the developer clicks "Use" on
 * another profile, or deletes the last one.
 *
 * Both halves are silent when they go wrong: the watermark is one in-memory
 * slot shared by every tick, and the loop keeps ticking whatever the mode
 * resolves to. `reanchorPolling` is what every activation path calls
 * (`activateProfile` in app/actions/credentials.ts), so it is the seam.
 */
describe("a profile change while the relay is running", () => {
  const PROFILE_A = "profile-a";
  const PROFILE_B = "profile-b";

  /** A promise a test resolves by hand, to hold a tick at one await. */
  function held<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it("does not let the outgoing tick move the new profile's watermark", async () => {
    // B last relayed ten minutes ago; A is mid-tick on an event created now.
    const bCursorMs = Date.now() - 600_000;
    hoisted.config.set(`poll_cursor:sandbox:${PROFILE_B}`, String(bCursorMs));
    hoisted.activeProfileIdSync.mockReturnValue(PROFILE_A);
    hoisted.fetchPayPalWebhookEventsRaw.mockResolvedValueOnce([
      envelope("WH-A-LAST", 1_000),
    ]);
    // A's tick is held inside the forward: past the generation check that
    // follows its fetch, before the watermark write after its event loop.
    // That window is exactly where a click on "Use" catches it.
    const forward = held<ForwardResult>();
    hoisted.forwardToApp.mockImplementationOnce(() => forward.promise);

    await startPolling();
    await flush();

    // The switch. B's tick starts immediately and is held at its token
    // fetch, which is what gives A's tick a window to finish inside — two
    // network round-trips before B reads the watermark.
    hoisted.activeProfileIdSync.mockReturnValue(PROFILE_B);
    const tokenForB = held<string>();
    hoisted.getPayPalToken.mockImplementationOnce(() => tokenForB.promise);
    await reanchorPolling();
    await flush();

    forward.resolve({
      ok: true,
      status: 200,
      timedOut: false,
      attempt: {
        timestamp: "t",
        targetUrl: "http://localhost:3000/hook",
        status: 200,
        latencyMs: 5,
      },
    });
    await flush();
    tokenForB.resolve("TOKEN-B");
    await flush();

    // B's window starts at B's own cursor minus the overlap. Anchored on A's
    // newest event instead, every event of B's older than that is classified
    // as history and never relayed — silent and permanent, which is the one
    // thing the per-profile cursor exists to prevent.
    const startTimes = hoisted.fetchPayPalWebhookEventsRaw.mock.calls.map((c) =>
      String(c[1]),
    );
    expect(startTimes).toHaveLength(2);
    expect(Date.parse(at(startTimes, 1))).toBe(bCursorMs - 60_000);
  });

  it("stops the relay when the last profile is deleted", async () => {
    hoisted.activeProfileIdSync.mockReturnValue(PROFILE_A);
    await startPolling();
    await flush();
    expect(getPollerState().active).toBe(true);

    // Deleting the last profile: nothing left to authenticate as, and the
    // mode that falls out of zero profiles is offline.
    hoisted.hasStoredCredentials.mockReturnValue(false);
    hoisted.isOffline.mockResolvedValue(true);
    hoisted.activeProfileIdSync.mockReturnValue(null);
    hoisted.fetchPayPalWebhookEventsRaw.mockClear();

    await reanchorPolling();
    await vi.advanceTimersByTimeAsync(60_000);

    // The same refusal the button would have given, in the same field the UI
    // reads. Re-anchoring without asking kept the loop ticking against the
    // emulator's own environment with no credentials behind it.
    expect(getPollerState()).toMatchObject({
      active: false,
      lastError: NO_SANDBOX_CREDENTIALS_MESSAGE,
    });
    expect(hoisted.fetchPayPalWebhookEventsRaw).not.toHaveBeenCalled();
  });

  it("stops the relay when the switch lands PayPal Emulator in offline mode", async () => {
    hoisted.activeProfileIdSync.mockReturnValue(PROFILE_A);
    await startPolling();
    await flush();

    hoisted.isOffline.mockResolvedValue(true);
    hoisted.fetchPayPalWebhookEventsRaw.mockClear();

    await reanchorPolling();
    await vi.advanceTimersByTimeAsync(60_000);

    // Offline, the emulator delivers straight to the forward URL, so a relay
    // ticking here would write polled rows into offline.db for events nobody
    // asked PayPal for.
    expect(getPollerState().active).toBe(false);
    expect(getPollerState().lastError).toMatch(/online-only/);
    expect(hoisted.fetchPayPalWebhookEventsRaw).not.toHaveBeenCalled();
  });
});
