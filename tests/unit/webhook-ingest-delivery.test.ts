/**
 * The delivery pipeline of lib/webhook-ingest.ts: handleDelivery, the
 * redelivery/promotion path, and the two UI-driven actions (retryForward,
 * reverifyDelivery).
 *
 * Everything here was previously proven only by the 11 webhook specs over
 * HTTP, against a server whose PayPal answers come from the recording proxy.
 * That leaves the states the pipeline exists FOR unreachable: PayPal not
 * answering (the held delivery, its 503, and its later promotion), PayPal
 * answering FAILURE on a redelivery, two redeliveries racing to promote one
 * row, and the retry/re-verify refusals. Each is staged here by answering
 * verify-webhook-signature differently and reading back the STORED ROW, the
 * HTTP status, and whether the forward target was called — never an internal.
 *
 * The claims these tests exist to defend (#345): every attempt PayPal makes
 * and PayPal signed reaches the developer's app, the app's answer is what
 * PayPal is told, and however many attempts arrive, PayPal Emulator stores the event
 * once and applies it to its own tables once. A transmission id reused on
 * different bytes, a rejected event's redelivery, and a body that is not the
 * stored one never reach the app at all.
 *
 * Real SQLite in a temp dir; a routing `fetch` stub for the PayPal API and
 * the forward target. Nothing in lib/ is mocked, except in the last two
 * blocks, which replace the developer-facing processing module to throw or
 * to count.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  SECOND_CLIENT_ID,
  SECOND_CLIENT_SECRET,
  SECOND_PROFILE_ID,
  SECOND_PROFILE_LABEL,
  TEST_CLIENT_ID,
  tempDataDir,
} from "../support/temp-data-dir";
import {
  clearStoredProfiles,
  restoreStoredProfile,
  setStoredProfiles,
  testProfile,
} from "../support/credential-profiles";
import {
  deliveryRequest,
  eventBody,
  FORWARD_URL,
  paypalHeaders,
  routeFetch,
  tokenForClient,
  TOKEN_PATH,
  until,
  VERIFY_PATH,
  type Answer,
  type FetchRouter,
} from "../support/webhook-ingest-harness";
import { at } from "../support/at";
import type { DeliveryOrigin, EventVerification } from "@/lib/webhook-policy";
import type { ReceivedEvent } from "@/lib/webhook-store";
import type * as WebhookStoreModule from "@/lib/webhook-store";
import { eventBus, PAYPAL_EMULATOR_TRANSFER } from "@/lib/event-bus";

tempDataDir("ingest-delivery", { environment: "sandbox", credentials: true });
process.env.PAYPAL_EMULATOR_FORWARD_URL = FORWARD_URL;
delete process.env.PAYPAL_EMULATOR_FORWARD_UNVERIFIED;

/** The endpoint id the tunnel registered, as the route would pass it in. */
const TUNNEL_WEBHOOK_ID = "WH-TUNNEL-EP-1";

// Every `@/lib` module is opened through a deferred import, not a static one
// hoisted ABOVE the tempDataDir() call, so the data dir is set before any of
// them first reads it. Belt and braces since #285: lib/db and lib/state-store
// resolve the dir per use (tests/support/temp-data-dir.ts).
const openIngest = () => import("@/lib/webhook-ingest");
const openStore = () => import("@/lib/webhook-store");
const openPayPalApi = () => import("@/lib/paypal-api");
const openForward = () => import("@/lib/forward");
const openMapping = () => import("@/lib/event-mapping");

/** What the three entry points answer with, as the tests read it. */
interface PipelineAnswer {
  received?: boolean;
  duplicate?: boolean;
  verification?: string;
  forwarding?: boolean;
  recovered?: boolean;
  forwarded?: boolean;
  blocked?: boolean;
  blockReason?: string | null;
  detail?: string;
  overridden?: boolean;
  ok?: boolean;
  attempt?: { status: number | null; error?: string };
  /** Refusals carry the shared `{ name, message }` envelope (#182). */
  name?: string;
  message?: string;
}

let router: FetchRouter;

beforeEach(async () => {
  router = routeFetch();
  // getPayPalToken caches on globalThis, which outlives this file — a token
  // cached elsewhere would skip the exchange these tests stage.
  (await openPayPalApi()).clearPayPalToken();
  // A previous test may have emptied the profile list to prove the
  // no-credentials refusal; every other case needs it back.
  await restoreStoredProfile();
  process.env.PAYPAL_EMULATOR_FORWARD_URL = FORWARD_URL;
  delete process.env.PAYPAL_EMULATOR_FORWARD_UNVERIFIED;
  // Every refusal writes a line to the server log. Its wording is asserted
  // in the sibling file (logForwardDecision); silenced here so a 40-test run
  // does not print 40 warnings.
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let sequence = 0;

/** Ids unique across the file, so one test's rows never answer another's. */
function ids(label: string): { eventId: string; transmissionId: string } {
  sequence += 1;
  return {
    eventId: `WH-${label.toUpperCase()}-${sequence}`,
    transmissionId: `tx-${label}-${sequence}`,
  };
}

/** POST a delivery at the pipeline, as the route does. */
async function deliver(opts: {
  rawBody: string;
  transmissionId: string;
  origin?: DeliveryOrigin;
  tunnelWebhookId?: string | null;
  headers?: Record<string, string>;
}): Promise<{ res: Response; body: PipelineAnswer }> {
  const { handleDelivery } = await openIngest();
  const req = deliveryRequest(
    opts.rawBody,
    opts.headers ?? paypalHeaders({ transmissionId: opts.transmissionId }),
  );
  const res = await handleDelivery(
    req,
    opts.tunnelWebhookId === undefined
      ? TUNNEL_WEBHOOK_ID
      : opts.tunnelWebhookId,
    opts.origin ?? "tunnel",
  );
  return { res, body: (await res.json()) as PipelineAnswer };
}

/** The stored row, or a failure naming the id that was not there. */
async function row(id: string): Promise<ReceivedEvent> {
  const { getEvent } = await openStore();
  const stored = await getEvent(id);
  if (!stored) throw new Error(`no stored delivery ${id}`);
  return stored;
}

describe("handleDelivery — a delivery off the tunnel", () => {
  it("stores, forwards, processes, and emits one inbound transfer", async () => {
    const { eventId, transmissionId } = ids("verified");
    const rawBody = eventBody({ id: eventId });
    router.on(VERIFY_PATH, { json: { verification_status: "SUCCESS" } });
    router.on(FORWARD_URL, { status: 202, json: { ok: true } });
    const transfers: unknown[] = [];
    const onTransfer = (event: unknown) => transfers.push(event);
    eventBus.on(PAYPAL_EMULATOR_TRANSFER, onTransfer);

    try {
      const { res, body } = await deliver({ rawBody, transmissionId });

      // A tunnel caller gets a bare acknowledgement. PayPal Emulator owes an
      // unauthenticated sender nothing beyond "your bytes arrived".
      expect(res.status).toBe(200);
      expect(body).toEqual({ received: true });

      const stored = await row(transmissionId);
      expect(stored.verification).toBe("verified");
      expect(stored.forwardBlockReason).toBe(null);
      expect(stored.verificationWebhookId).toBe(TUNNEL_WEBHOOK_ID);

      const sent = at(router.to(FORWARD_URL), 0);
      expect(sent.body).toBe(rawBody);
      expect(sent.headers["x-paypal-emulator-signature-verification"]).toBe(
        "verified",
      );
      expect(sent.headers["x-paypal-emulator-webhook-id"]).toBe(
        TUNNEL_WEBHOOK_ID,
      );
      expect(
        await until("the forward attempt", async () => {
          const now = await row(transmissionId);
          return now.attempts.length ? now : undefined;
        }),
      ).toBeTruthy();
      expect(
        await until("the event to be applied", async () => {
          const now = await row(transmissionId);
          return now.processed === true ? now.processed : undefined;
        }),
      ).toBe(true);
      expect(transfers).toContainEqual({
        kind: "webhook",
        direction: "inbound",
        outcome: "ok",
      });
    } finally {
      eventBus.off(PAYPAL_EMULATOR_TRANSFER, onTransfer);
    }
  });

  it("stores a forgery, refuses to relay it, and still answers 200", async () => {
    const { eventId, transmissionId } = ids("failed");
    router.on(VERIFY_PATH, { json: { verification_status: "FAILURE" } });

    const { res } = await deliver({
      rawBody: eventBody({ id: eventId }),
      transmissionId,
    });

    // Settled, so PayPal must stop redelivering — but nothing was relayed.
    expect(res.status).toBe(200);
    const stored = await row(transmissionId);
    expect(stored.verification).toBe("failed");
    expect(stored.forwardBlockReason).toBe("signature-failed");
    expect(stored.processed).toBe(false);
    expect(router.to(FORWARD_URL)).toHaveLength(0);
  });

  it("holds a plausibly signed delivery PayPal did not answer for, and asks for a redelivery", async () => {
    const { eventId, transmissionId } = ids("held");
    router.on(VERIFY_PATH, { text: "<html>outage</html>" });

    const { res, body } = await deliver({
      rawBody: eventBody({ id: eventId }),
      transmissionId,
    });

    // 503, not 200: a 2xx would tell PayPal the event is handled and strand
    // a legitimate delivery behind a temporary outage.
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(body.verification).toBe("verification-pending");
    const stored = await row(transmissionId);
    expect(stored.verification).toBe("verification-pending");
    expect(stored.forwardBlockReason).toBe("verification-pending");
    expect(router.to(FORWARD_URL)).toHaveLength(0);
  });

  it("answers signature-less junk definitively rather than holding it", async () => {
    // Without this, anyone could post unsigned junk at the tunnel during a
    // PayPal outage and have PayPal Emulator answer 503 forever behind a queue it can
    // never resolve.
    const { eventId, transmissionId } = ids("junk");
    router.on(VERIFY_PATH, { text: "<html>outage</html>" });

    const { res } = await deliver({
      rawBody: eventBody({ id: eventId }),
      transmissionId,
      headers: paypalHeaders({ transmissionId, sig: "" }),
    });

    expect(res.status).toBe(200);
    const stored = await row(transmissionId);
    expect(stored.verification).toBe("unverified");
    expect(stored.forwardBlockReason).toBe("unverified-tunnel");
    expect(router.to(FORWARD_URL)).toHaveLength(0);
  });

  it("refuses a payload over the size cap without storing anything", async () => {
    const { eventId, transmissionId } = ids("toobig");
    const { handleDelivery } = await openIngest();
    const req = deliveryRequest(eventBody({ id: eventId }), {
      ...paypalHeaders({ transmissionId }),
      "content-length": "2000000",
    });

    const res = await handleDelivery(req, TUNNEL_WEBHOOK_ID, "tunnel");

    expect(res.status).toBe(413);
    const { getEvent } = await openStore();
    expect(await getEvent(transmissionId)).toBe(undefined);
  });

  it("stores a body it could not parse as UNKNOWN rather than dropping it", async () => {
    const { transmissionId } = ids("malformed");
    const { res } = await deliver({
      rawBody: "not json at all",
      transmissionId,
      origin: "local",
    });

    expect(res.status).toBe(200);
    expect((await row(transmissionId)).type).toBe("UNKNOWN");
  });
});

describe("handleDelivery — one event, one forward", () => {
  it("refuses a replayed transmission id", async () => {
    // The transmission id is an attacker-controllable header: a replay must
    // not overwrite the stored original, nor trigger a second forward.
    const first = ids("replay-a");
    const second = ids("replay-b");
    router.on(VERIFY_PATH, { json: { verification_status: "SUCCESS" } });
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });

    await deliver({
      rawBody: eventBody({ id: first.eventId }),
      transmissionId: first.transmissionId,
    });
    const { res, body } = await deliver({
      rawBody: eventBody({ id: second.eventId }),
      transmissionId: first.transmissionId,
    });

    expect(res.status).toBe(200);
    expect(body).toEqual({ received: true, duplicate: true });
    expect(router.to(FORWARD_URL)).toHaveLength(1);
    // The stored row is still the first delivery's event.
    expect((await row(first.transmissionId)).rawBody).toContain(first.eventId);
  });

  it("relays a verbatim replay of a verified attempt, and stores it once", async () => {
    // Same transmission id, bytes and headers: the signature is genuine, so
    // PayPal confirms it again and PayPal Emulator relays it like any redelivery
    // (SECURITY.md). Storage and processing are what stay once; the
    // handler's de-duplication by event id is what absorbs the replay.
    const { eventId, transmissionId } = ids("replay-verbatim");
    const rawBody = eventBody({ id: eventId });
    router.on(VERIFY_PATH, { json: { verification_status: "SUCCESS" } });
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });

    await deliver({ rawBody, transmissionId });
    const { res, body } = await deliver({ rawBody, transmissionId });

    expect(res.status).toBe(200);
    expect(body).toEqual({ received: true, duplicate: true });
    expect(router.to(FORWARD_URL)).toHaveLength(2);
    const { findEventsByPayloadId } = await openStore();
    const rows = await findEventsByPayloadId(eventId);
    expect(rows).toHaveLength(1);
    expect(at(rows, 0).attempts).toHaveLength(2);
  });

  it("acknowledges a redelivery of a rejected event without asking PayPal again", async () => {
    // Keyed on the event id in the BODY, and looked up BEFORE any
    // verification call: nothing a redelivery says can make a rejected event
    // forwardable, so a redelivery storm of one must not become a storm of
    // verify-webhook-signature calls.
    const { eventId, transmissionId } = ids("settled");
    const rawBody = eventBody({ id: eventId });
    router.on(VERIFY_PATH, { json: { verification_status: "FAILURE" } });

    await deliver({ rawBody, transmissionId });
    router.clearCalls();

    const { res, body } = await deliver({
      rawBody,
      transmissionId: `${transmissionId}-attempt-2`,
    });

    expect(res.status).toBe(200);
    expect(body).toEqual({ received: true, duplicate: true });
    expect(router.calls).toHaveLength(0);
  });

  it("touches nothing when handed a redelivery of an already rejected event", async () => {
    // The same guard as above, at the other entry: `redelivery` re-checks
    // the row's state itself rather than trusting the caller's read, so a
    // stale read cannot forward what the policy refused.
    const { addEvent } = await openStore();
    const { eventId, transmissionId } = ids("settled-direct");
    const event: ReceivedEvent = {
      id: transmissionId,
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: new Date().toISOString(),
      headers: paypalHeaders({ transmissionId }),
      rawBody: eventBody({ id: eventId }),
      forwarded: false,
      attempts: [],
      verification: "failed",
      origin: "tunnel",
      forwardBlockReason: "signature-failed",
      processed: false,
    };
    await addEvent(event);
    const { redelivery } = await openIngest();

    const res = await redelivery({
      existing: event,
      verification: "verified",
      eventType: event.type,
      headers: event.headers,
      rawBody: event.rawBody,
      ackDeadlineEpochMs: Date.now() + 10_000,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, duplicate: true });
    expect(router.to(FORWARD_URL)).toHaveLength(0);
    expect((await row(transmissionId)).attempts).toEqual([]);
  });

  it("never lets an imposter body claiming a held event's id touch that row", async () => {
    const { eventId, transmissionId } = ids("imposter");
    router.on(VERIFY_PATH, { text: "<html>outage</html>" });
    await deliver({ rawBody: eventBody({ id: eventId }), transmissionId });

    // Same event id, different bytes: somebody else's payload. The match is
    // byte equality of the body and nothing else.
    router.on(VERIFY_PATH, { json: { verification_status: "SUCCESS" } });
    const { body } = await deliver({
      rawBody: eventBody({ id: eventId, type: "PAYMENT.CAPTURE.DENIED" }),
      transmissionId: `${transmissionId}-imposter`,
    });

    expect(body.duplicate).toBe(true);
    // The held delivery is still held, still unforwarded, still its own body.
    const held = await row(transmissionId);
    expect(held.verification).toBe("verification-pending");
    expect(held.type).toBe("PAYMENT.CAPTURE.COMPLETED");
    expect(router.to(FORWARD_URL)).toHaveLength(0);
  });
});

describe("handleDelivery — recovering a held delivery", () => {
  it("promotes it on the redelivery PayPal confirms, and forwards that attempt", async () => {
    const { eventId, transmissionId } = ids("recovered");
    const rawBody = eventBody({ id: eventId });
    router.on(VERIFY_PATH, { text: "<html>outage</html>" });
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });

    const first = await deliver({ rawBody, transmissionId });
    expect(first.res.status).toBe(503);

    // PayPal's next attempt carries its OWN transmission id, time and
    // signature — the same event, re-signed.
    router.on(VERIFY_PATH, { json: { verification_status: "SUCCESS" } });
    const retryHeaders = paypalHeaders({
      transmissionId: `${transmissionId}-attempt-2`,
      time: "2026-01-01T00:05:00Z",
      sig: "cmVzaWduZWQ=",
    });
    const second = await deliver({
      rawBody,
      transmissionId: `${transmissionId}-attempt-2`,
      headers: retryHeaders,
    });

    expect(second.res.status).toBe(200);
    expect(second.body).toEqual({
      received: true,
      verification: "verified",
      recovered: true,
    });

    const stored = await row(transmissionId);
    expect(stored.verification).toBe("verified");
    // The headers of the attempt that VERIFIED are now on the row, so a
    // later re-forward sends something the developer's handler can check
    // against PayPal itself.
    expect(stored.headers["paypal-transmission-sig"]).toBe("cmVzaWduZWQ=");
    expect(router.to(FORWARD_URL)).toHaveLength(1);
    expect(
      at(router.to(FORWARD_URL), 0).headers["paypal-transmission-id"],
    ).toBe(`${transmissionId}-attempt-2`);
    // The endpoint the held row was verified against, so the receiver can
    // check the signature this attempt carries.
    expect(
      at(router.to(FORWARD_URL), 0).headers["x-paypal-emulator-webhook-id"],
    ).toBe(TUNNEL_WEBHOOK_ID);

    // A third attempt (PayPal is at-least-once) reaches the app too, as it
    // would with no PayPal Emulator in between, under its own signature. It is not
    // stored again: still one row, with one forward attempt per delivery.
    const third = await deliver({
      rawBody,
      transmissionId: `${transmissionId}-attempt-3`,
    });
    expect(third.res.status).toBe(200);
    expect(third.body).toEqual({ received: true, duplicate: true });
    expect(router.to(FORWARD_URL)).toHaveLength(2);
    expect(
      at(router.to(FORWARD_URL), 1).headers["paypal-transmission-id"],
    ).toBe(`${transmissionId}-attempt-3`);
    expect((await row(transmissionId)).attempts).toHaveLength(2);
  });

  it("asks about the endpoint it held, not one registered since", async () => {
    // A tunnel restart between two attempts of one event mints a new
    // endpoint. The webhook id is inside the signature, so asking about the
    // new one would make PayPal answer FAILURE for a genuine event, and the
    // id forwarded afterwards would not be the id it was checked against.
    const { eventId, transmissionId } = ids("reregistered");
    const rawBody = eventBody({ id: eventId });
    router.on(VERIFY_PATH, { text: "<html>outage</html>" });
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });
    await deliver({ rawBody, transmissionId });

    router.on(VERIFY_PATH, { json: { verification_status: "SUCCESS" } });
    const second = await deliver({
      rawBody,
      transmissionId: `${transmissionId}-attempt-2`,
      tunnelWebhookId: "WH-TUNNEL-EP-2",
    });

    expect(second.body).toEqual({
      received: true,
      verification: "verified",
      recovered: true,
    });
    expect(at(router.to(VERIFY_PATH), 1).body).toContain(
      `"webhook_id":"${TUNNEL_WEBHOOK_ID}"`,
    );
    expect(
      at(router.to(FORWARD_URL), 0).headers["x-paypal-emulator-webhook-id"],
    ).toBe(TUNNEL_WEBHOOK_ID);
  });

  it("settles it as failed when PayPal answers FAILURE on the redelivery", async () => {
    const { eventId, transmissionId } = ids("held-failed");
    const rawBody = eventBody({ id: eventId });
    router.on(VERIFY_PATH, { text: "<html>outage</html>" });
    await deliver({ rawBody, transmissionId });

    router.on(VERIFY_PATH, { json: { verification_status: "FAILURE" } });
    const { res, body } = await deliver({
      rawBody,
      transmissionId: `${transmissionId}-attempt-2`,
    });

    expect(res.status).toBe(200);
    expect(body.verification).toBe("failed");
    const stored = await row(transmissionId);
    expect(stored.verification).toBe("failed");
    expect(stored.forwardBlockReason).toBe("signature-failed");
    expect(router.to(FORWARD_URL)).toHaveLength(0);
  });

  it("keeps holding it while PayPal still cannot be reached", async () => {
    const { eventId, transmissionId } = ids("held-again");
    const rawBody = eventBody({ id: eventId });
    router.on(VERIFY_PATH, { text: "<html>outage</html>" });
    await deliver({ rawBody, transmissionId });

    const { res, body } = await deliver({
      rawBody,
      transmissionId: `${transmissionId}-attempt-2`,
    });

    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(body.verification).toBe("verification-pending");
    expect((await row(transmissionId)).verification).toBe(
      "verification-pending",
    );
  });

  it("lets only one of two concurrent redeliveries promote the row, and forwards both", async () => {
    const { eventId, transmissionId } = ids("race");
    const rawBody = eventBody({ id: eventId });
    router.on(VERIFY_PATH, { text: "<html>outage</html>" });
    await deliver({ rawBody, transmissionId });

    router.on(VERIFY_PATH, { json: { verification_status: "SUCCESS" } });
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });
    const both = await Promise.all([
      deliver({ rawBody, transmissionId: `${transmissionId}-a` }),
      deliver({ rawBody, transmissionId: `${transmissionId}-b` }),
    ]);

    // Exactly one won the promotion, so PayPal Emulator processes the event once.
    // Both attempts are PayPal's and both verified, so the app sees both, as
    // it would from PayPal directly.
    expect(both.map((r) => r.res.status)).toEqual([200, 200]);
    expect(both.filter((r) => r.body.recovered === true)).toHaveLength(1);
    expect(router.to(FORWARD_URL)).toHaveLength(2);
    expect((await row(transmissionId)).verification).toBe("verified");
  });
});

/**
 * The acknowledgment contract (#345): a tunnel delivery's answer to PayPal is
 * the developer's handler's answer, so PayPal's own retry schedule is what
 * recovers a handler that failed. Bounded, because PayPal stops waiting after
 * about 30 seconds.
 */
describe("handleDelivery — what PayPal is told about the handler's answer", () => {
  // Several tests fake setTimeout before their first delivery, and a module
  // import started under a faked clock never finishes. Loading the pipeline
  // here makes each test pass alone as well as with its neighbors.
  beforeEach(async () => {
    await openIngest();
  });

  /**
   * Drive a delivery to completion under fake timers: the forward's abort
   * timer is only scheduled once verification and the insert are done, so
   * the clock is stepped until the answer arrives rather than all at once.
   */
  async function settleUnderFakeTimers<T>(pending: Promise<T>): Promise<T> {
    let settled = false;
    void pending.then(
      () => (settled = true),
      () => (settled = true),
    );
    for (let step = 0; !settled && step < 400; step += 1) {
      await vi.advanceTimersByTimeAsync(100);
    }
    return pending;
  }

  it.each([
    { handler: "answers 204", answer: { status: 204, json: {} }, told: 200 },
    {
      handler: "answers 500",
      answer: { status: 500, text: "boom" },
      told: 502,
    },
    {
      handler: "answers 404",
      answer: { status: 404, text: "nope" },
      told: 502,
    },
    {
      handler: "is unreachable",
      answer: { networkError: "connect ECONNREFUSED 127.0.0.1:4599" },
      told: 502,
    },
  ] satisfies { handler: string; answer: Answer; told: number }[])(
    "answers PayPal $told when the handler $handler",
    async ({ answer, told }) => {
      const { eventId, transmissionId } = ids("ack");
      router.on(FORWARD_URL, answer);

      const { res, body } = await deliver({
        rawBody: eventBody({ id: eventId }),
        transmissionId,
      });

      expect(res.status).toBe(told);
      expect(body).toEqual({ received: true });
      // The forward was awaited, so its attempt is on the row already.
      const stored = await row(transmissionId);
      expect(stored.attempts).toHaveLength(1);
      // PayPal Emulator's own record of the event does not depend on the handler.
      expect(stored.verification).toBe("verified");
    },
  );

  it("answers 200 when there is no handler to forward to", async () => {
    const { eventId, transmissionId } = ids("ack-no-target");
    delete process.env.PAYPAL_EMULATOR_FORWARD_URL;

    const { res } = await deliver({
      rawBody: eventBody({ id: eventId }),
      transmissionId,
    });

    expect(res.status).toBe(200);
    expect(router.to(FORWARD_URL)).toHaveLength(0);
  });

  it("gives up on a handler that never answers after the forward timeout, and answers 502", async () => {
    const { FORWARD_TIMEOUT_MS } = await openForward();
    const { eventId, transmissionId } = ids("ack-hang");
    router.on(FORWARD_URL, { neverAnswers: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const started = Date.now();
      const { res } = await settleUnderFakeTimers(
        deliver({ rawBody: eventBody({ id: eventId }), transmissionId }),
      );
      const elapsed = Date.now() - started;

      expect(res.status).toBe(502);
      expect(elapsed).toBeGreaterThanOrEqual(FORWARD_TIMEOUT_MS);
      expect(elapsed).toBeLessThan(FORWARD_TIMEOUT_MS + 200);
      const attempt = at((await row(transmissionId)).attempts, 0);
      expect(attempt.status).toBe(null);
      expect(attempt.error).toBe(
        `Request timed out after ${FORWARD_TIMEOUT_MS / 1000}s`,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { side: "just inside", afterMs: -100, told: 200, attempts: [200] },
    { side: "just past", afterMs: 100, told: 502, attempts: [null] },
  ])(
    "passes on a slow handler's answer $side the forward deadline",
    async ({ afterMs, told, attempts }) => {
      const { FORWARD_TIMEOUT_MS } = await openForward();
      const { eventId, transmissionId } = ids("ack-edge");
      router.on(FORWARD_URL, {
        answersAfterMs: FORWARD_TIMEOUT_MS + afterMs,
        answer: { status: 200, json: { ok: true } },
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const { res } = await settleUnderFakeTimers(
          deliver({ rawBody: eventBody({ id: eventId }), transmissionId }),
        );

        expect(res.status).toBe(told);
        expect(
          (await row(transmissionId)).attempts.map((a) => a.status),
        ).toEqual(attempts);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("shortens the forward to what is left of PayPal's window", async () => {
    // Verification that ate 22 of the 25 seconds (a slow token exchange,
    // say) leaves the handler 3 seconds, not the full forward timeout.
    const { ACKNOWLEDGMENT_WINDOW_MS } = await openIngest();
    const { eventId, transmissionId } = ids("ack-window");
    router.on(VERIFY_PATH, () => {
      vi.setSystemTime(Date.now() + ACKNOWLEDGMENT_WINDOW_MS - 3_000);
      return { json: { verification_status: "SUCCESS" } };
    });
    router.on(FORWARD_URL, { neverAnswers: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const started = Date.now();
      const { res } = await settleUnderFakeTimers(
        deliver({ rawBody: eventBody({ id: eventId }), transmissionId }),
      );

      expect(res.status).toBe(502);
      expect(Date.now() - started).toBeLessThanOrEqual(
        ACKNOWLEDGMENT_WINDOW_MS,
      );
      expect(at((await row(transmissionId)).attempts, 0).error).toBe(
        "Request timed out after 3s",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { left: "the window is already spent", remainingMs: () => -1_000 },
    {
      left: "1 ms under the minimum budget is left",
      remainingMs: (minimum: number) => minimum - 1,
    },
  ])(
    "forwards nothing and asks for a redelivery when $left",
    async ({ remainingMs }) => {
      const { ACKNOWLEDGMENT_WINDOW_MS, MIN_FORWARD_BUDGET_MS } =
        await openIngest();
      const { eventId, transmissionId } = ids("ack-spent");
      router.on(VERIFY_PATH, () => {
        vi.setSystemTime(
          Date.now() +
            ACKNOWLEDGMENT_WINDOW_MS -
            remainingMs(MIN_FORWARD_BUDGET_MS),
        );
        return { json: { verification_status: "SUCCESS" } };
      });
      router.on(FORWARD_URL, { status: 200, json: { ok: true } });
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const { res } = await deliver({
          rawBody: eventBody({ id: eventId }),
          transmissionId,
        });

        expect(res.status).toBe(503);
        expect(res.headers.get("Retry-After")).toBe("60");
        // No attempt is recorded, so nothing in the feed blames a handler
        // that was never given time to answer.
        expect(router.to(FORWARD_URL)).toHaveLength(0);
        // Stored and verified, so PayPal's redelivery is what forwards it.
        const stored = await row(transmissionId);
        expect(stored.verification).toBe("verified");
        expect(stored.attempts).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("still forwards with exactly the minimum budget left", async () => {
    const { ACKNOWLEDGMENT_WINDOW_MS, MIN_FORWARD_BUDGET_MS } =
      await openIngest();
    const { eventId, transmissionId } = ids("ack-min");
    router.on(VERIFY_PATH, () => {
      vi.setSystemTime(
        Date.now() + ACKNOWLEDGMENT_WINDOW_MS - MIN_FORWARD_BUDGET_MS,
      );
      return { json: { verification_status: "SUCCESS" } };
    });
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { res } = await deliver({
        rawBody: eventBody({ id: eventId }),
        transmissionId,
      });

      expect(res.status).toBe(200);
      expect((await row(transmissionId)).attempts.map((a) => a.status)).toEqual(
        [200],
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers a handler that failed once when PayPal redelivers", async () => {
    const { eventId, transmissionId } = ids("ack-recover");
    const rawBody = eventBody({ id: eventId });
    let answered = 0;
    router.on(FORWARD_URL, () =>
      ++answered === 1
        ? { status: 500, text: "boom" }
        : { status: 200, json: { ok: true } },
    );

    const first = await deliver({ rawBody, transmissionId });
    expect(first.res.status).toBe(502);

    const retryHeaders = paypalHeaders({
      transmissionId: `${transmissionId}-attempt-2`,
      time: "2026-01-01T00:05:00Z",
      sig: "cmVkZWxpdmVyZWQ=",
    });
    const second = await deliver({
      rawBody,
      transmissionId: `${transmissionId}-attempt-2`,
      headers: retryHeaders,
    });

    expect(second.res.status).toBe(200);
    expect(second.body).toEqual({ received: true, duplicate: true });
    // The redelivery's own signature was checked, then relayed unchanged
    // alongside the exact bytes PayPal signed.
    expect(router.to(VERIFY_PATH)).toHaveLength(2);
    const relayed = at(router.to(FORWARD_URL), 1);
    expect(relayed.body).toBe(rawBody);
    expect(relayed.headers["paypal-transmission-id"]).toBe(
      `${transmissionId}-attempt-2`,
    );
    expect(relayed.headers["paypal-transmission-sig"]).toBe("cmVkZWxpdmVyZWQ=");
    expect(relayed.headers["x-paypal-emulator-signature-verification"]).toBe(
      "verified",
    );
    expect(relayed.headers["x-paypal-emulator-webhook-id"]).toBe(
      TUNNEL_WEBHOOK_ID,
    );
    // Still one stored delivery, now with both attempts on it.
    const stored = await row(transmissionId);
    expect(stored.attempts.map((a) => a.status)).toEqual([500, 200]);
    const { getEvent } = await openStore();
    expect(await getEvent(`${transmissionId}-attempt-2`)).toBe(undefined);
  });

  it("tells PayPal's redelivery apart from a retry, and counts only the retry", async () => {
    const { eventId, transmissionId } = ids("ack-attempt-source");
    const rawBody = eventBody({ id: eventId });
    let answered = 0;
    router.on(FORWARD_URL, () =>
      ++answered === 1
        ? { status: 500, text: "boom" }
        : { status: 200, json: { ok: true } },
    );
    const redelivered = `${transmissionId}-attempt-2`;

    await deliver({ rawBody, transmissionId });
    await deliver({ rawBody, transmissionId: redelivered });
    const { retryForward } = await openIngest();
    await retryForward(transmissionId);

    const stored = await row(transmissionId);
    // Each attempt says what sent it and which PayPal transmission it
    // carried. The retry re-sends the stored delivery, so it carries the
    // original transmission id rather than a new one.
    expect(
      stored.attempts.map(({ trigger, transmissionId: id }) => ({
        trigger,
        id,
      })),
    ).toEqual([
      { trigger: "delivery", id: transmissionId },
      { trigger: "delivery", id: redelivered },
      { trigger: "retry", id: transmissionId },
    ]);
    // Three attempts, one of which PayPal Emulator re-sent: the feed's Retries reads
    // 1, not the 2 that counting every attempt after the first would give.
    const { toWebhookEvent } = await openMapping();
    expect(toWebhookEvent(stored).retries).toBe(1);
  });

  it("keeps answering 502 while the handler keeps failing", async () => {
    const { eventId, transmissionId } = ids("ack-still-failing");
    const rawBody = eventBody({ id: eventId });
    router.on(FORWARD_URL, { status: 500, text: "boom" });

    await deliver({ rawBody, transmissionId });
    const again = await deliver({
      rawBody,
      transmissionId: `${transmissionId}-attempt-2`,
    });

    expect(again.res.status).toBe(502);
    expect((await row(transmissionId)).attempts).toHaveLength(2);
  });

  it("does not relay a redelivery whose own signature fails", async () => {
    // The body matches a verified event, but the headers this attempt
    // carries are not PayPal's. Relaying them marked "verified" would vouch
    // for a signature nobody checked.
    const { eventId, transmissionId } = ids("ack-forged-redelivery");
    const rawBody = eventBody({ id: eventId });
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });
    await deliver({ rawBody, transmissionId });

    router.on(VERIFY_PATH, { json: { verification_status: "FAILURE" } });
    const forged = await deliver({
      rawBody,
      transmissionId: `${transmissionId}-forged`,
    });

    expect(forged.res.status).toBe(200);
    expect(forged.body).toEqual({ received: true, duplicate: true });
    expect(router.to(FORWARD_URL)).toHaveLength(1);
    expect((await row(transmissionId)).verification).toBe("verified");
  });

  it("asks for another redelivery when PayPal cannot confirm this one", async () => {
    const { eventId, transmissionId } = ids("ack-redelivery-outage");
    const rawBody = eventBody({ id: eventId });
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });
    await deliver({ rawBody, transmissionId });

    router.on(VERIFY_PATH, { text: "<html>outage</html>" });
    const again = await deliver({
      rawBody,
      transmissionId: `${transmissionId}-attempt-2`,
    });

    expect(again.res.status).toBe(503);
    expect(again.res.headers.get("Retry-After")).toBe("60");
    expect(router.to(FORWARD_URL)).toHaveLength(1);
  });

  it("relays both of two concurrent first attempts, and stores one", async () => {
    // Two attempts of a NEW event racing to the insert: one stores the row,
    // the other finds it and is relayed as a redelivery rather than dropped.
    const { eventId, transmissionId } = ids("ack-concurrent");
    const rawBody = eventBody({ id: eventId });
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });

    const both = await Promise.all([
      deliver({ rawBody, transmissionId: `${transmissionId}-a` }),
      deliver({ rawBody, transmissionId: `${transmissionId}-b` }),
    ]);

    expect(both.map((r) => r.res.status)).toEqual([200, 200]);
    expect(router.to(FORWARD_URL)).toHaveLength(2);
    const { getEvent } = await openStore();
    const rows = (
      await Promise.all([
        getEvent(`${transmissionId}-a`),
        getEvent(`${transmissionId}-b`),
      ])
    ).filter((r) => r !== undefined);
    expect(rows).toHaveLength(1);
    expect(at(rows, 0).attempts).toHaveLength(2);
  });
});

describe("handleDelivery — a delivery that reached loopback", () => {
  it("relays an unsigned local delivery and reports the outcome", async () => {
    // Loopback already implies access to this machine, so relaying an
    // unsigned local delivery crosses no trust boundary — it is what keeps
    // hand-rolled curl deliveries working.
    const { eventId, transmissionId } = ids("local-plain");
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });

    const { res, body } = await deliver({
      rawBody: eventBody({ id: eventId }),
      transmissionId,
      origin: "local",
      headers: { "paypal-transmission-id": transmissionId },
    });

    expect(res.status).toBe(200);
    expect(body).toEqual({
      received: true,
      verification: "unverified",
      forwarding: true,
    });
    expect(router.to(FORWARD_URL)).toHaveLength(1);
    expect((await row(transmissionId)).forwardBlockReason).toBe(null);
  });

  it("refuses to relay a tampered local delivery, and says why", async () => {
    const { transmissionId, rawBody, headers } =
      await tamperedPayPalEmulatorDelivery();

    const { res, body } = await deliver({
      rawBody,
      transmissionId,
      origin: "local",
      headers,
    });

    expect(res.status).toBe(200);
    expect(body.verification).toBe("failed");
    expect(body.blocked).toBe(true);
    expect(body.blockReason).toBe("signature-failed");
    expect(body.detail).toContain("forged or was modified in transit");
    expect(body.overridden).toBe(undefined);
    expect(router.to(FORWARD_URL)).toHaveLength(0);
  });

  it("relays a rejected delivery when the development bypass is on, marked as such", async () => {
    process.env.PAYPAL_EMULATOR_FORWARD_UNVERIFIED = "true";
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });
    const { transmissionId, rawBody, headers } =
      await tamperedPayPalEmulatorDelivery();

    const { body } = await deliver({
      rawBody,
      transmissionId,
      origin: "local",
      headers,
    });

    expect(body.blocked).toBe(false);
    expect(body.blockReason).toBe("signature-failed");
    expect(body.overridden).toBe(true);
    // The relay says on the wire that PayPal Emulator rejected it, so a handler can
    // refuse it even if the developer forgot the flag was on.
    expect(
      at(router.to(FORWARD_URL), 0).headers[
        "x-paypal-emulator-forward-override"
      ],
    ).toBe("signature-failed");
    // And the refusal is still recorded on the row for the feed to show.
    expect((await row(transmissionId)).forwardBlockReason).toBe(
      "signature-failed",
    );
  });

  it("never holds a local delivery, whatever PayPal is doing", async () => {
    // The pending state exists for tunnel deliveries only: a local one is
    // judged by a local scheme, and PayPal is never asked.
    const { eventId, transmissionId } = ids("local-never-held");
    router.on(VERIFY_PATH, { neverAnswers: true });
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });

    const { res } = await deliver({
      rawBody: eventBody({ id: eventId }),
      transmissionId,
      origin: "local",
    });

    expect(res.status).toBe(200);
    expect(router.to(VERIFY_PATH)).toHaveLength(0);
  });
});

/**
 * A PayPal Emulator-signed emulator delivery whose body was altered after signing —
 * the one local delivery the policy refuses by default.
 */
async function tamperedPayPalEmulatorDelivery(): Promise<{
  transmissionId: string;
  rawBody: string;
  headers: Record<string, string>;
}> {
  const { signWebhookDelivery } = await import("@/lib/emulator/signature");
  const { eventId, transmissionId } = ids("tampered");
  const signedBody = eventBody({ id: eventId });
  const time = "2026-01-01T00:00:00Z";
  const paypalEmulatorId = `WH-MOCK-${transmissionId}`;
  return {
    transmissionId: paypalEmulatorId,
    rawBody: signedBody.replace("COMPLETED", "DECLINED"),
    headers: paypalHeaders({
      transmissionId: paypalEmulatorId,
      time,
      sig: signWebhookDelivery(paypalEmulatorId, time, signedBody),
    }),
  };
}

describe("retryForward", () => {
  /** Store a delivery in a given state, without going through receipt. */
  async function stored(opts: {
    verification: EventVerification;
    origin?: DeliveryOrigin;
    verificationWebhookId?: string | null;
    headers?: Record<string, string>;
  }): Promise<ReceivedEvent> {
    const { addEvent } = await openStore();
    const { eventId, transmissionId } = ids("stored");
    const event: ReceivedEvent = {
      id: transmissionId,
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: new Date().toISOString(),
      headers: opts.headers ?? paypalHeaders({ transmissionId }),
      rawBody: eventBody({ id: eventId }),
      forwarded: false,
      attempts: [],
      verification: opts.verification,
      origin: opts.origin ?? "tunnel",
      verificationWebhookId:
        opts.verificationWebhookId === undefined
          ? TUNNEL_WEBHOOK_ID
          : opts.verificationWebhookId,
      processed: false,
    };
    await addEvent(event);
    return event;
  }

  it("re-sends a permitted delivery and records the attempt", async () => {
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });
    const event = await stored({ verification: "verified" });
    const { retryForward } = await openIngest();

    const res = await retryForward(event.id);
    const body = (await res.json()) as PipelineAnswer;

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    const sent = at(router.to(FORWARD_URL), 0);
    expect(sent.headers["x-paypal-emulator-retry"]).toBe("1");
    expect(sent.headers["x-paypal-emulator-signature-verification"]).toBe(
      "verified",
    );
    expect(at((await row(event.id)).attempts, 0).status).toBe(200);
  });

  it("re-states the endpoint id the delivery was signed as", async () => {
    // The retry is the forward that used to arrive without it, so a receiver
    // verified the first delivery and rejected its retry (#343).
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });
    const event = await stored({ verification: "verified" });
    const { retryForward } = await openIngest();

    await retryForward(event.id);

    expect(
      at(router.to(FORWARD_URL), 0).headers["x-paypal-emulator-webhook-id"],
    ).toBe(TUNNEL_WEBHOOK_ID);
  });

  it("keeps an emulator delivery's own endpoint id when none was stored", async () => {
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });
    const { transmissionId } = ids("emulator-retry");
    const event = await stored({
      verification: "paypal-emulator-signed",
      origin: "local",
      verificationWebhookId: null,
      headers: {
        ...paypalHeaders({ transmissionId }),
        "x-paypal-emulator-webhook-id": "WH-MOCK-EP-EMULATOR",
      },
    });
    const { retryForward } = await openIngest();

    await retryForward(event.id);

    expect(
      at(router.to(FORWARD_URL), 0).headers["x-paypal-emulator-webhook-id"],
    ).toBe("WH-MOCK-EP-EMULATOR");
  });

  it("invents no endpoint id for a row stored before one was recorded", async () => {
    // A legacy row. Stating the current registration would turn a valid
    // stored signature into a failure, so the header stays absent and a
    // receiver with its own PAYPAL_WEBHOOK_ID can still verify.
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });
    const event = await stored({
      verification: "verified",
      verificationWebhookId: null,
    });
    const { retryForward } = await openIngest();

    await retryForward(event.id);

    expect(at(router.to(FORWARD_URL), 0).headers).not.toHaveProperty(
      "x-paypal-emulator-webhook-id",
    );
  });

  it("reports an unreachable app as a 502, with the attempt recorded", async () => {
    router.on(FORWARD_URL, { networkError: "ECONNREFUSED 127.0.0.1:4599" });
    const event = await stored({ verification: "verified" });
    const { retryForward } = await openIngest();

    const res = await retryForward(event.id);
    const body = (await res.json()) as PipelineAnswer;

    expect(res.status).toBe(502);
    expect(body.attempt?.status).toBe(null);
    expect(at((await row(event.id)).attempts, 0).error).toContain(
      "ECONNREFUSED",
    );
  });

  it("records a refusal by the app as an attempt, not a PayPal Emulator error", async () => {
    router.on(FORWARD_URL, { status: 422, json: { error: "nope" } });
    const event = await stored({ verification: "verified" });
    const { retryForward } = await openIngest();

    const res = await retryForward(event.id);
    const body = (await res.json()) as PipelineAnswer;

    expect(res.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.attempt?.status).toBe(422);
  });

  it("refuses to re-send a delivery the policy rejected", async () => {
    // A delivery PayPal Emulator refused to relay cannot be relayed by clicking retry
    // either — the receive path and this path obey ONE policy.
    const event = await stored({ verification: "failed" });
    const { retryForward } = await openIngest();

    const res = await retryForward(event.id);
    const body = (await res.json()) as PipelineAnswer;

    expect(res.status).toBe(403);
    expect(body.blockReason).toBe("signature-failed");
    expect(body.verification).toBe("failed");
    expect(router.to(FORWARD_URL)).toHaveLength(0);
  });

  it("fails closed for a delivery stored before origin tracking existed", async () => {
    // "We don't know where it came from" is not "it's fine": such a row
    // could have arrived off the tunnel.
    const event = await stored({
      verification: "unverified",
      origin: "unknown",
    });
    const { retryForward } = await openIngest();

    const res = await retryForward(event.id);
    const body = (await res.json()) as PipelineAnswer;

    expect(res.status).toBe(403);
    expect(body.blockReason).toBe("unverified-unknown-origin");
    expect(router.to(FORWARD_URL)).toHaveLength(0);
  });

  it("re-sends a rejected delivery once the bypass is on, marked as such", async () => {
    // Re-decided on every retry, so an event blocked while the bypass was
    // off becomes retryable the moment it is turned on — and stops being
    // retryable when it goes back off.
    const event = await stored({ verification: "failed" });
    const { retryForward } = await openIngest();
    expect((await retryForward(event.id)).status).toBe(403);

    process.env.PAYPAL_EMULATOR_FORWARD_UNVERIFIED = "true";
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });
    expect((await retryForward(event.id)).status).toBe(200);
    expect(
      at(router.to(FORWARD_URL), 0).headers[
        "x-paypal-emulator-forward-override"
      ],
    ).toBe("signature-failed");
  });

  it("answers 404 for an event PayPal Emulator does not have", async () => {
    const { retryForward } = await openIngest();
    const res = await retryForward("tx-never-stored");
    expect(res.status).toBe(404);
    // `{ name, message }` since #182 — one envelope for every refusal under
    // app/api. `name` is the stable key; `message` is free to be reworded.
    const body = (await res.json()) as PipelineAnswer;
    expect(body.name).toBe("PAYPAL_EMULATOR_EVENT_NOT_FOUND");
    // The message names the id, so a 404 tells a typo from a delivery PayPal Emulator
    // never stored.
    expect(body.message).toContain("tx-never-stored");
  });

  it("answers 422 when no forward target is configured", async () => {
    delete process.env.PAYPAL_EMULATOR_FORWARD_URL;
    const event = await stored({ verification: "verified" });
    const { retryForward } = await openIngest();

    const res = await retryForward(event.id);

    expect(res.status).toBe(422);
    const body = (await res.json()) as PipelineAnswer;
    expect(body.name).toBe("PAYPAL_EMULATOR_FORWARD_URL_MISSING");
    expect(body.message).toContain("forward target in Settings");
    expect(router.calls).toHaveLength(0);
  });
});

describe("reverifyDelivery", () => {
  /** A held delivery, created the way one really arises: no answer. */
  async function heldDelivery(): Promise<string> {
    const { eventId, transmissionId } = ids("reverify");
    router.on(VERIFY_PATH, { text: "<html>outage</html>" });
    const { res } = await deliver({
      rawBody: eventBody({ id: eventId }),
      transmissionId,
    });
    expect(res.status).toBe(503);
    router.clearCalls();
    return transmissionId;
  }

  it("promotes the delivery and forwards it once when PayPal now confirms it", async () => {
    const id = await heldDelivery();
    router.on(VERIFY_PATH, { json: { verification_status: "SUCCESS" } });
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });
    const { reverifyDelivery } = await openIngest();

    const body = (await (await reverifyDelivery(id)).json()) as PipelineAnswer;

    expect(body).toEqual({
      verification: "verified",
      recovered: true,
      forwarded: true,
    });
    expect((await row(id)).verification).toBe("verified");
    expect(router.to(FORWARD_URL)).toHaveLength(1);
    // Asked about the endpoint that received THIS delivery, not a newer one,
    // and the forward states the same id it was asked about.
    expect(at(router.to(VERIFY_PATH), 0).body).toContain(
      `"webhook_id":"${TUNNEL_WEBHOOK_ID}"`,
    );
    expect(
      at(router.to(FORWARD_URL), 0).headers["x-paypal-emulator-webhook-id"],
    ).toBe(TUNNEL_WEBHOOK_ID);
  });

  it("lets only one of two concurrent re-verifications promote and forward", async () => {
    const id = await heldDelivery();
    router.on(VERIFY_PATH, { json: { verification_status: "SUCCESS" } });
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });
    const { reverifyDelivery } = await openIngest();

    const answers = await Promise.all([
      reverifyDelivery(id),
      reverifyDelivery(id),
    ]);
    const bodies = (await Promise.all(
      answers.map((r) => r.json()),
    )) as PipelineAnswer[];

    expect(bodies.filter((b) => b.recovered === true)).toHaveLength(1);
    expect(bodies.filter((b) => b.forwarded === true)).toHaveLength(1);
    expect(router.to(FORWARD_URL)).toHaveLength(1);
  });

  it("settles the delivery as failed when PayPal answers FAILURE", async () => {
    const id = await heldDelivery();
    router.on(VERIFY_PATH, { json: { verification_status: "FAILURE" } });
    const { reverifyDelivery } = await openIngest();

    const body = (await (await reverifyDelivery(id)).json()) as PipelineAnswer;

    expect(body.verification).toBe("failed");
    expect(body.blocked).toBe(true);
    expect(body.blockReason).toBe("signature-failed");
    const stored = await row(id);
    expect(stored.verification).toBe("failed");
    expect(stored.forwardBlockReason).toBe("signature-failed");
    expect(router.to(FORWARD_URL)).toHaveLength(0);
  });

  it("settles it as terminally unverified when PayPal refuses the question", async () => {
    // A 400 means these signature values will never be evaluated: holding
    // the row would leave it stuck behind a re-verify that always refuses.
    // Unverified, never "failed" — PayPal gave no verdict on the signature.
    const id = await heldDelivery();
    router.on(VERIFY_PATH, { status: 400, json: { name: "INVALID_REQUEST" } });
    const { reverifyDelivery } = await openIngest();

    const body = (await (await reverifyDelivery(id)).json()) as PipelineAnswer;

    expect(body.verification).toBe("unverified");
    expect(body.blockReason).toBe("unverified-tunnel");
    const stored = await row(id);
    expect(stored.verification).toBe("unverified");
    expect(stored.forwardBlockReason).toBe("unverified-tunnel");
  });

  it("keeps the delivery held, and re-verifiable, while PayPal cannot be reached", async () => {
    const id = await heldDelivery();
    router.on(VERIFY_PATH, { text: "<html>still down</html>" });
    const { reverifyDelivery } = await openIngest();

    const res = await reverifyDelivery(id);
    const body = (await res.json()) as PipelineAnswer;

    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(body.verification).toBe("verification-pending");
    expect((await row(id)).verification).toBe("verification-pending");
  });

  it("keeps it held when the token exchange fails, rather than settling it", async () => {
    // A token PayPal Emulator could not get is a PayPal Emulator-side, temporary problem — it
    // says nothing about the delivery, so the row must stay held rather than
    // acquire a verdict nobody gave.
    const id = await heldDelivery();
    router.on(TOKEN_PATH, { status: 401, json: { error: "invalid_client" } });
    const { reverifyDelivery } = await openIngest();

    const res = await reverifyDelivery(id);

    expect(res.status).toBe(503);
    expect((await row(id)).verification).toBe("verification-pending");
    expect(router.to(VERIFY_PATH)).toHaveLength(0);
  });

  it("answers 404 for an event PayPal Emulator does not have", async () => {
    const { reverifyDelivery } = await openIngest();
    expect((await reverifyDelivery("tx-never-stored")).status).toBe(404);
  });

  it("refuses to re-verify a delivery that already reached a verdict", async () => {
    const { eventId, transmissionId } = ids("settled-reverify");
    router.on(VERIFY_PATH, { json: { verification_status: "FAILURE" } });
    await deliver({ rawBody: eventBody({ id: eventId }), transmissionId });
    const { reverifyDelivery } = await openIngest();

    const res = await reverifyDelivery(transmissionId);
    const body = (await res.json()) as PipelineAnswer;

    expect(res.status).toBe(409);
    expect(body.verification).toBe("failed");
    // Each 409 carries its OWN name: a caller has to be able to tell "already
    // settled" from "nothing to ask PayPal with" without reading prose.
    expect(body.name).toBe("PAYPAL_EMULATOR_NOT_AWAITING_VERIFICATION");
    expect(body.message).toContain("awaiting verification");
  });

  it("refuses when PayPal Emulator has no credentials to ask with", async () => {
    // The state this really arises in: an offline PayPal Emulator, whose feed shows a
    // held delivery (a seeded sample, or one stored before the credentials
    // were removed). Re-verification asks PayPal directly, so there is
    // nothing to ask with — and the credential check is also what puts
    // PayPal Emulator in offline mode, so the row has to be one offline mode can see.
    await clearStoredProfiles();
    const { addEvent } = await openStore();
    const { eventId, transmissionId } = ids("offline-held");
    await addEvent({
      id: transmissionId,
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: new Date().toISOString(),
      headers: paypalHeaders({ transmissionId }),
      rawBody: eventBody({ id: eventId }),
      forwarded: false,
      attempts: [],
      verification: "verification-pending",
      origin: "tunnel",
      verificationWebhookId: TUNNEL_WEBHOOK_ID,
      processed: false,
    });
    const { reverifyDelivery } = await openIngest();

    const res = await reverifyDelivery(transmissionId);

    expect(res.status).toBe(409);
    const body = (await res.json()) as PipelineAnswer;
    expect(body.name).toBe("PAYPAL_EMULATOR_REVERIFY_NEEDS_PAYPAL");
    expect(body.message).toContain("saved sandbox profile");
    expect(router.calls).toHaveLength(0);
  });

  it("refuses when PayPal Emulator never recorded which endpoint received the delivery", async () => {
    // A newer tunnel's id would answer FAILURE for a perfectly good
    // delivery: better to say we cannot check than to record a verdict that
    // isn't one.
    const { addEvent } = await openStore();
    const { eventId, transmissionId } = ids("no-endpoint");
    await addEvent({
      id: transmissionId,
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: new Date().toISOString(),
      headers: paypalHeaders({ transmissionId }),
      rawBody: eventBody({ id: eventId }),
      forwarded: false,
      attempts: [],
      verification: "verification-pending",
      origin: "tunnel",
      verificationWebhookId: null,
      processed: false,
    });
    const { reverifyDelivery } = await openIngest();

    const res = await reverifyDelivery(transmissionId);

    expect(res.status).toBe(409);
    const body = (await res.json()) as PipelineAnswer;
    expect(body.name).toBe("PAYPAL_EMULATOR_VERIFICATION_ENDPOINT_UNKNOWN");
    expect(body.message).toContain("webhook endpoint");
    expect(router.calls).toHaveLength(0);
  });
});

describe("reverifyDelivery asks as the profile that owns the endpoint (#837)", () => {
  /** The endpoint the tunnel registered inside the SECOND profile's app. */
  const OWNED_ENDPOINT = "WH-OWNED-BY-SECOND";

  beforeEach(async () => {
    // Two apps, and the FIRST is the active one.
    await setStoredProfiles([
      testProfile(),
      testProfile({
        id: SECOND_PROFILE_ID,
        label: SECOND_PROFILE_LABEL,
        clientId: SECOND_CLIENT_ID,
        secret: SECOND_CLIENT_SECRET,
      }),
    ]);
  });

  afterEach(() => {
    // The registration and its testing seam both outlive a test otherwise.
    delete globalThis.__paypalEmulatorTunnel;
    delete process.env.PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID;
  });

  /**
   * Hold a delivery to `endpoint` the way one really is held (PayPal gave no
   * answer), then let PayPal answer the way it does once it is back: SUCCESS
   * only to the bearer of the app that owns the endpoint, FAILURE to any
   * other app's.
   */
  async function heldThrough(
    endpoint: string,
    ownerClientId: string,
  ): Promise<string> {
    const { eventId, transmissionId } = ids("owned");
    router.on(VERIFY_PATH, { text: "<html>outage</html>" });
    const { res } = await deliver({
      rawBody: eventBody({ id: eventId }),
      transmissionId,
      tunnelWebhookId: endpoint,
    });
    expect(res.status).toBe(503);
    router.on(VERIFY_PATH, (call) => ({
      json: {
        verification_status:
          call.headers.authorization ===
          `Bearer ${tokenForClient(ownerClientId)}`
            ? "SUCCESS"
            : "FAILURE",
      },
    }));
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });
    router.clearCalls();
    return transmissionId;
  }

  it("sends the owner's token, not the active profile's, after the tunnel moved on", async () => {
    const { setTunnelWebhookId } = await import("@/lib/tunnel");
    setTunnelWebhookId(OWNED_ENDPOINT, SECOND_PROFILE_ID);
    const id = await heldThrough(OWNED_ENDPOINT, SECOND_CLIENT_ID);
    expect((await row(id)).verificationProfileId).toBe(SECOND_PROFILE_ID);
    // The tunnel re-registers for the active profile while the delivery is
    // held, so only the owner recorded on the row still names the app.
    setTunnelWebhookId("WH-REREGISTERED-FOR-FIRST", testProfile().id);
    const { reverifyDelivery } = await openIngest();

    const body = (await (await reverifyDelivery(id)).json()) as PipelineAnswer;

    expect(body.verification).toBe("verified");
    const verify = at(router.to(VERIFY_PATH), 0);
    expect(verify.headers.authorization).toBe(
      `Bearer ${tokenForClient(SECOND_CLIENT_ID)}`,
    );
    expect(verify.body).toContain(`"webhook_id":"${OWNED_ENDPOINT}"`);
    expect(router.to(FORWARD_URL)).toHaveLength(1);
  });

  it("keeps the delivery held, asking nobody, when its owner is no longer a stored profile", async () => {
    const { setTunnelWebhookId } = await import("@/lib/tunnel");
    setTunnelWebhookId(OWNED_ENDPOINT, SECOND_PROFILE_ID);
    const id = await heldThrough(OWNED_ENDPOINT, SECOND_CLIENT_ID);
    // The owning sandbox is removed; the active one is still there to be
    // (wrongly) asked as.
    await setStoredProfiles([testProfile()]);
    const { reverifyDelivery } = await openIngest();

    const res = await reverifyDelivery(id);
    const body = (await res.json()) as PipelineAnswer;

    // A refusal naming the cause, not the "PayPal could not be reached" 503,
    // and no verdict: the row is exactly as held as it was.
    expect(res.status).toBe(409);
    expect(body.name).toBe("PAYPAL_EMULATOR_VERIFICATION_OWNER_UNKNOWN");
    expect(body.message).toContain("no longer saved");
    expect(body.verification).toBe("verification-pending");
    expect(router.calls).toHaveLength(0);
    expect((await row(id)).verification).toBe("verification-pending");
  });

  it("asks a seeded endpoint, which records no owner, as the active profile", async () => {
    process.env.PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID = "WH-SEEDED";
    const id = await heldThrough("WH-SEEDED", TEST_CLIENT_ID);
    expect((await row(id)).verificationProfileId).toBe(null);
    const { reverifyDelivery } = await openIngest();

    const body = (await (await reverifyDelivery(id)).json()) as PipelineAnswer;

    expect(body.verification).toBe("verified");
    expect(at(router.to(VERIFY_PATH), 0).headers.authorization).toBe(
      `Bearer ${tokenForClient(TEST_CLIENT_ID)}`,
    );
  });
});

describe("a capture event writes a payment only when PayPal verified it (#334)", () => {
  /** A capture delivery naming its order, so a write would land on it. */
  function captureBody(eventId: string, orderId: string): string {
    return JSON.stringify({
      id: eventId,
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      create_time: "2026-01-01T00:00:00Z",
      resource: {
        id: `CAP-${eventId}`,
        status: "COMPLETED",
        amount: { value: "31.00", currency_code: "USD" },
        supplementary_data: { related_ids: { order_id: orderId } },
      },
    });
  }

  async function payment(orderId: string) {
    const { getPaymentById } = await import("@/lib/sync-store");
    return getPaymentById(orderId);
  }

  it("verified: the order is written, marked as confirmed", async () => {
    const { eventId, transmissionId } = ids("capture-ok");
    const orderId = `ORDER-${eventId}`;
    router.on(VERIFY_PATH, { json: { verification_status: "SUCCESS" } });

    await deliver({ rawBody: captureBody(eventId, orderId), transmissionId });

    expect(
      await until("the confirmed row", async () => payment(orderId)),
    ).toMatchObject({ source: "webhook", status: "COMPLETED" });
  });

  it.each([
    [
      "forged (PayPal answered FAILURE)",
      () =>
        router.on(VERIFY_PATH, { json: { verification_status: "FAILURE" } }),
    ],
    [
      "held (PayPal did not answer)",
      () => router.on(VERIFY_PATH, { text: "<html>outage</html>" }),
    ],
    [
      "unverifiable (PayPal refused the question)",
      () =>
        router.on(VERIFY_PATH, {
          status: 400,
          json: { name: "VALIDATION_ERROR" },
        }),
    ],
  ])("%s: no payment row", async (_name, arrange) => {
    const { eventId, transmissionId } = ids("capture-refused");
    const orderId = `ORDER-${eventId}`;
    arrange();

    await deliver({ rawBody: captureBody(eventId, orderId), transmissionId });

    expect((await row(transmissionId)).processed).toBe(false);
    expect(await payment(orderId)).toBeNull();
  });

  it("locally signed (the emulator already applied it): no payment row", async () => {
    const { signWebhookDelivery } = await import("@/lib/emulator/signature");
    const { eventId, transmissionId } = ids("capture-local");
    const orderId = `ORDER-${eventId}`;
    const rawBody = captureBody(eventId, orderId);
    const paypalEmulatorId = `WH-MOCK-${transmissionId}`;
    const time = "2026-01-01T00:00:00Z";

    await deliver({
      rawBody,
      transmissionId: paypalEmulatorId,
      origin: "local",
      headers: paypalHeaders({
        transmissionId: paypalEmulatorId,
        time,
        sig: signWebhookDelivery(paypalEmulatorId, time, rawBody),
      }),
    });

    expect((await row(paypalEmulatorId)).verification).toBe(
      "paypal-emulator-signed",
    );
    expect(await payment(orderId)).toBeNull();
  });
});

/** The `[paypal-emulator] …` warnings logged under `message`, with their arguments. */
function warnings(message: string): unknown[][] {
  return vi
    .mocked(console.warn)
    .mock.calls.filter(([logged]) => logged === message);
}

/**
 * A verified delivery stored as the route stores one, before processStored
 * runs: not applied, no reason.
 */
async function storeVerified(
  rowId: string,
  type: string,
  rawBody: string,
): Promise<void> {
  const { addEventIfNew } = await openStore();
  await addEventIfNew({
    id: rowId,
    type,
    receivedAt: new Date().toISOString(),
    headers: {},
    rawBody,
    forwarded: false,
    attempts: [],
    verification: "verified",
    origin: "tunnel",
    processed: false,
  });
}

/** The row once processStored has recorded something other than the insert. */
async function settled(rowId: string): Promise<ReceivedEvent> {
  return until("the processing outcome", async () => {
    const stored = await row(rowId);
    return stored.processed === true || stored.processedReason
      ? stored
      : undefined;
  });
}

describe("processStored records what processing came to (#876)", () => {
  /** A BILLING.SUBSCRIPTION.ACTIVATED envelope around `resource`. */
  function activated(eventId: string, resource: unknown): string {
    return JSON.stringify({
      id: eventId,
      event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
      resource,
    });
  }

  it("an applied BILLING.SUBSCRIPTION.ACTIVATED reads processed = true, with no reason", async () => {
    const { eventId, transmissionId } = ids("applied-876");
    // Priced by its last payment and naming no plan, so nothing asks PayPal.
    const rawBody = activated(eventId, {
      id: `I-${eventId}`,
      status: "ACTIVE",
      billing_info: {
        last_payment: { amount: { value: "9.99", currency_code: "USD" } },
      },
    });
    await storeVerified(
      transmissionId,
      "BILLING.SUBSCRIPTION.ACTIVATED",
      rawBody,
    );

    const { processStored } = await openIngest();
    processStored(
      transmissionId,
      "BILLING.SUBSCRIPTION.ACTIVATED",
      rawBody,
      null,
    );

    expect(await settled(transmissionId)).toMatchObject({
      processed: true,
      processedReason: null,
    });
    expect(
      warnings("[paypal-emulator] webhook processing failed"),
    ).toHaveLength(0);
  });

  it.each([
    [
      "a body that is not JSON",
      "BILLING.SUBSCRIPTION.ACTIVATED",
      () => "{",
      "body-not-json",
    ],
    [
      "a null body",
      "BILLING.SUBSCRIPTION.ACTIVATED",
      () => "null",
      "no-resource",
    ],
    [
      "a body with no resource",
      "BILLING.SUBSCRIPTION.ACTIVATED",
      (eventId: string) => JSON.stringify({ id: eventId }),
      "no-resource",
    ],
    [
      "an event type PayPal Emulator does not act on",
      "CHECKOUT.ORDER.APPROVED",
      (eventId: string) => activated(eventId, { id: `ORDER-${eventId}` }),
      "unsupported-event-type",
    ],
  ] as const)(
    "%s reads processed = false with its reason",
    async (_name, type, rawBodyFor, reason) => {
      const { eventId, transmissionId } = ids("skipped-876");
      const rawBody = rawBodyFor(eventId);
      await storeVerified(transmissionId, type, rawBody);

      const { processStored } = await openIngest();
      processStored(transmissionId, type, rawBody, null);

      expect(await settled(transmissionId)).toMatchObject({
        processed: false,
        processedReason: reason,
      });
      // A skip is a decision, not a fault: nothing for the log.
      expect(
        warnings("[paypal-emulator] webhook processing failed"),
      ).toHaveLength(0);
    },
  );
});

describe("processing a verified event that throws", () => {
  it("processStored logs the event id and type when processing throws, records it as failed, and still acknowledges the delivery", async () => {
    // The developer's transitions are applied fire-and-forget: a throw must
    // leave a visible "failed" and a log line, never break receipt. The only
    // way to stage a throwing handler is to replace the processing module, so
    // this block re-imports the pipeline with it mocked — hence its own
    // describe.
    vi.resetModules();
    vi.doMock("@/lib/webhook-processing", () => ({
      processWebhookEvent: () => Promise.reject(new Error("handler blew up")),
    }));
    try {
      const { eventId, transmissionId } = ids("process-throws");
      const rawBody = eventBody({ id: eventId });
      router.on(VERIFY_PATH, { json: { verification_status: "SUCCESS" } });
      router.on(FORWARD_URL, { status: 200, json: { ok: true } });

      const { res } = await deliver({ rawBody, transmissionId });

      expect(res.status).toBe(200);
      expect(await settled(transmissionId)).toMatchObject({
        processed: false,
        processedReason: "failed",
      });
      const failures = warnings("[paypal-emulator] webhook processing failed");
      expect(failures).toHaveLength(1);
      const [, logged, error] = at(failures, 0);
      expect(logged).toEqual({
        rowId: transmissionId,
        eventType: "PAYMENT.CAPTURE.COMPLETED",
      });
      expect(error).toEqual(new Error("handler blew up"));
      // The ids and the error, never the body PayPal sent.
      expect(JSON.stringify(at(failures, 0))).not.toContain(rawBody);
    } finally {
      vi.doUnmock("@/lib/webhook-processing");
      vi.resetModules();
    }
  });

  it("processStored logs when recording the outcome fails", async () => {
    // The store is the one thing that can fail AFTER processing settled.
    // Replaced for this test only: setProcessed has its own tests against a
    // real database (webhook-store), this one is about who hears of it.
    const { eventId, transmissionId } = ids("record-throws");
    const rawBody = eventBody({ id: eventId });
    await storeVerified(transmissionId, "PAYMENT.CAPTURE.COMPLETED", rawBody);
    vi.resetModules();
    vi.doMock("@/lib/webhook-store", async (importOriginal) => ({
      ...(await importOriginal<typeof WebhookStoreModule>()),
      setProcessed: () => Promise.reject(new Error("disk I/O error")),
    }));
    try {
      const { processStored } = await openIngest();
      processStored(transmissionId, "PAYMENT.CAPTURE.COMPLETED", rawBody, null);

      const unrecorded = await until("the log line", async () => {
        const logged = warnings(
          "[paypal-emulator] could not record webhook processing outcome",
        );
        return logged.length ? logged : undefined;
      });
      expect(unrecorded).toHaveLength(1);
      expect(at(unrecorded, 0)[1]).toEqual({ rowId: transmissionId });
      expect(at(unrecorded, 0)[2]).toEqual(new Error("disk I/O error"));
    } finally {
      vi.doUnmock("@/lib/webhook-store");
      vi.resetModules();
    }
  });
});

describe("one processing pass however many attempts reach the handler", () => {
  /**
   * Replace the processing module with one that records every body it is
   * asked to apply, then run `scenario` against the re-imported pipeline.
   * PayPal Emulator's financial processing is what must stay once per event while
   * PayPal's redeliveries are made visible to the handler (#345).
   */
  async function countingApplications(
    scenario: () => Promise<void>,
  ): Promise<string[]> {
    const applied: string[] = [];
    vi.resetModules();
    vi.doMock("@/lib/webhook-processing", () => ({
      processWebhookEvent: (_type: string, rawBody: string) => {
        applied.push(rawBody);
        return Promise.resolve({ outcome: "applied" });
      },
    }));
    try {
      await scenario();
    } finally {
      vi.doUnmock("@/lib/webhook-processing");
      vi.resetModules();
    }
    return applied;
  }

  it("applies an event once across a failed forward and two concurrent redeliveries", async () => {
    const { eventId, transmissionId } = ids("process-once");
    const rawBody = eventBody({ id: eventId });
    let answered = 0;
    router.on(FORWARD_URL, () =>
      ++answered === 1
        ? { status: 500, text: "boom" }
        : { status: 200, json: { ok: true } },
    );

    const applied = await countingApplications(async () => {
      expect((await deliver({ rawBody, transmissionId })).res.status).toBe(502);
      await Promise.all([
        deliver({ rawBody, transmissionId: `${transmissionId}-b` }),
        deliver({ rawBody, transmissionId: `${transmissionId}-c` }),
      ]);
      await until("the processing outcome", async () =>
        (await row(transmissionId)).processed === true ? true : undefined,
      );
    });

    expect(router.to(FORWARD_URL)).toHaveLength(3);
    expect(applied).toEqual([rawBody]);
  });

  it("applies a held event once when two redeliveries race to promote it", async () => {
    const { eventId, transmissionId } = ids("process-once-held");
    const rawBody = eventBody({ id: eventId });
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });

    const applied = await countingApplications(async () => {
      router.on(VERIFY_PATH, { text: "<html>outage</html>" });
      expect((await deliver({ rawBody, transmissionId })).res.status).toBe(503);
      router.on(VERIFY_PATH, { json: { verification_status: "SUCCESS" } });
      await Promise.all([
        deliver({ rawBody, transmissionId: `${transmissionId}-a` }),
        deliver({ rawBody, transmissionId: `${transmissionId}-b` }),
      ]);
      await until("the processing outcome", async () =>
        (await row(transmissionId)).processed === true ? true : undefined,
      );
    });

    expect(router.to(FORWARD_URL)).toHaveLength(2);
    expect(applied).toEqual([rawBody]);
  });
});
