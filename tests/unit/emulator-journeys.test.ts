/**
 * `runJourney` — the guided multi-step stories behind the Test Lab's
 * journey buttons.
 *
 * A journey is the one place PayPal Emulator scripts the emulator on a developer's
 * behalf, so the step ORDER is the contract: it is what the docs promise and
 * what the webhook feed shows. Each journey is run for real here — against a
 * temp SQLite file, through the emulator's own endpoints — and asserted on
 * two axes: the labels it logged, in order, and the rows it left behind.
 *
 * `failure-recovery` is the reason this matters most: it depends on the
 * magic-amount scenarios firing in exactly one order (.09 accepted-then-
 * declined, .19 hard 422, .29 rate-limited-then-retried), and a journey that
 * silently swallowed one would still report success.
 *
 * Since #444 a journey's REST steps travel over HTTP through PayPal Emulator's
 * recording proxy instead of calling the emulator in process, so this file
 * has to supply the one thing a vitest process lacks: a socket. `fetch` is
 * stubbed to hand each request to the REAL route that would have answered
 * it — the proxy route for the proxy base, the emulator route for the base
 * the proxy forwards to. The stub simulates no behavior of its own, so what
 * runs here is the whole chain a Test Lab run really travels: token
 * exchange, proxy recording, emulator handler.
 *
 * The one thing it does simulate is a transport that FAILED, through
 * `intercept`: every user-visible failure sentence a run can produce is
 * behind a call that answered wrongly or never answered at all, and each of
 * those sentences is asserted below by the words a developer reads.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { MockInstance } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { JOURNEY_CATALOG } from "@/lib/journey-catalog";
import { MOCK_REQUEST_ID_PREFIX } from "@/lib/sample-ids";
import type * as JourneysModule from "@/lib/emulator/journeys";
import { at } from "../support/at";

tempDataDir("journeys", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

// Imported at module level, after the call above, not in the beforeAll
// below: loading the journeys, proxy and emulator route graph is nearly all
// of this file's setup, and a hook is timed while module evaluation is not
// (vitest has testTimeout and hookTimeout, no import timeout). Inside the
// hook it took 3.3s to 9.8s of the 10s hookTimeout across 19 loaded runs
// (1-minute load averages 42 to 230 on 14 cores), 97% or more of it these
// imports and at most 0.3s the seed, and a 20th run failed with "Hook timed
// out in 10000ms" before the first import returned (#937). Same shape as
// paypal-read-model.test.ts. Still after tempDataDir: the emulator route
// reads the data directory this file redirected, and the forward base has to
// be the one the proxy will really dial.
const journeys = await import("@/lib/emulator/journeys");
const store = await import("@/lib/sync-store");
const { seedOfflineData } = await import("@/lib/emulator/seed");
const { getApiBase } = await import("@/lib/env");
const proxy = await import("@/app/api/paypal/[...path]/route");
const emulator = await import("@/app/api/mock/[...path]/route");

/** The handlers one route exports, by the methods a journey sends. */
type RouteHandlers = Record<string, (req: Request) => Promise<Response>>;

/** The base a run is told to dial, as the Server Action composes it. */
const PROXY_BASE = "http://127.0.0.1:2999/api/paypal";

/**
 * Stand in for the route a call would have reached: return a `Response` to
 * answer it, throw to fail the transport, or return null to let the real
 * route answer. Reset after every test.
 */
type Intercept = (method: string, url: string) => Response | null;
let intercept: Intercept | null = null;

beforeAll(async () => {
  // The sample dataset gives subscriber-lifecycle a real plan to bill.
  await seedOfflineData("manual");

  const served: { base: string; handlers: RouteHandlers }[] = [
    {
      base: PROXY_BASE,
      handlers: { GET: proxy.GET, POST: proxy.POST },
    },
    // Where the proxy forwards offline, which is the emulator's own route.
    {
      base: await getApiBase(),
      handlers: { GET: emulator.GET, POST: emulator.POST },
    },
  ];

  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = (init.method ?? "GET").toUpperCase();
      const forced = intercept?.(method, url);
      if (forced) return forced;
      const handler = served.find((entry) => url.startsWith(`${entry.base}/`))
        ?.handlers[method];
      // Loud rather than a canned answer: an unrecognized address means the
      // code under test moved, and a stub that invented a reply would hide
      // that behind a passing suite.
      if (!handler) {
        throw new Error(`Nothing in this suite answers ${method} ${url}`);
      }
      // A real fetch sends the Host its URL names, and the emulator and the
      // proxy refuse a request without a loopback one (#944).
      const headers = new Headers(init.headers);
      headers.set("host", new URL(url).host);
      return handler(
        new Request(url, {
          method,
          headers,
          ...(init.body ? { body: init.body } : {}),
        }),
      );
    },
  );
});

afterEach(() => {
  intercept = null;
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/** Run a journey and fail loudly with its own error if it did not finish. */
async function run(id: string): Promise<JourneysModule.JourneyRunResult> {
  const result = await journeys.runJourney(id, { proxyBase: PROXY_BASE });
  expect(result.error).toBeUndefined();
  expect(result.success).toBe(true);
  expect(result.journeyId).toBe(id);
  expect(result.steps.every((s) => s.ok)).toBe(true);
  return result;
}

describe("runJourney — the catalogue", () => {
  it("has a runner for every catalogued journey", async () => {
    for (const meta of JOURNEY_CATALOG) {
      const result = await journeys.runJourney(meta.id, {
        proxyBase: PROXY_BASE,
      });
      expect(result.success).toBe(true);
    }
  });

  it("reports an unknown journey rather than throwing", async () => {
    const result = await journeys.runJourney("not-a-journey", {
      proxyBase: PROXY_BASE,
    });
    expect(result).toEqual({
      journeyId: "not-a-journey",
      success: false,
      steps: [],
      error: "Unknown journey: not-a-journey",
    });
  });
});

describe("what a run created", () => {
  it("names each resource by id, in the order the story made them", async () => {
    // The ids a Test Lab run links into (#447). Read off the RESULT and
    // checked against what the steps narrate: a link built by parsing a
    // step's prose breaks the first time the copy is reworded.
    const dispute = await run("purchase-dispute");
    expect(dispute.resources).toEqual([
      {
        kind: "order",
        id: at(String(at(dispute.steps, 0).detail).split(" "), 0),
      },
      { kind: "dispute", id: String(at(dispute.steps, 1).detail) },
    ]);

    const subscription = await run("subscriber-lifecycle");
    expect(subscription.resources).toEqual([
      {
        kind: "subscription",
        id: at(String(at(subscription.steps, 0).detail).split(" "), 0),
      },
    ]);
  });

  it("omits the field for a journey id that names nothing", async () => {
    expect(
      await journeys.runJourney("not-a-journey", { proxyBase: PROXY_BASE }),
    ).not.toHaveProperty("resources");
  });
});

describe("subscriber-lifecycle", () => {
  it("activates, renews twice, fails, suspends, recovers and renews again", async () => {
    const { steps } = await run("subscriber-lifecycle");
    expect(steps.map((s) => s.label)).toEqual([
      "Subscription activated",
      "Renewal 1 billed",
      "Renewal 2 billed",
      "Payment failed",
      "Subscription suspended",
      "Subscriber recovered",
      "Renewal billed again",
    ]);
    expect(at(steps, 1).detail).toBe("PAYMENT.SALE.COMPLETED");
    expect(at(steps, 3).detail).toBe("BILLING.SUBSCRIPTION.PAYMENT.FAILED");
    expect(at(steps, 5).detail).toBe("BILLING.SUBSCRIPTION.ACTIVATED");
  });

  it("leaves the journey's subscriber ACTIVE on a real, active plan", async () => {
    const { steps } = await run("subscriber-lifecycle");
    const id = at(String(at(steps, 0).detail).split(" "), 0);
    expect(id).toMatch(/^I-JRNY/);

    const row = await store.getSubscriberById(id);
    expect(row).toMatchObject({
      status: "ACTIVE",
      email: "journey.subscriber@email.com",
    });

    // The plan is one the store really holds, and it is ACTIVE.
    const plan = (await store.getSyncedPlans()).find(
      (p) => p.id === row?.planId,
    );
    expect(plan?.status).toBe("ACTIVE");
    expect(plan?.price).not.toBeNull();
    expect(row?.price).toEqual(plan?.price);
  });
});

describe("purchase-refund", () => {
  it("creates, approves, captures and refunds one $34 order", async () => {
    const { steps } = await run("purchase-refund");
    expect(steps.map((s) => s.label)).toEqual([
      "Order created and approved",
      "Payment captured",
      "Refund issued",
    ]);

    const orderId = String(at(steps, 0).detail);
    expect(orderId).toMatch(/^ORD-/);
    // The capture id the step reports is the deterministic one.
    expect(at(steps, 1).detail).toBe(`CAP-${orderId.slice(4)} · $34.00`);
    expect(at(steps, 2).detail).toBe("PAYMENT.CAPTURE.REFUNDED");

    expect(await store.getOrderById(orderId)).toMatchObject({
      status: "REFUNDED",
      amount: 34,
      currency: "USD",
      customer: "journey.buyer@email.com",
      intent: "CAPTURE",
    });

    // Every call the scenario made went through the real proxy, which
    // recorded it as the Test Lab's and so never as the app's (#1052).
    const { getApiLogs, hasDeveloperProxyCall } =
      await import("@/lib/api-log-store");
    const calls = (await getApiLogs(500)).filter(
      (log) => !log.id.startsWith(MOCK_REQUEST_ID_PREFIX),
    );
    expect(calls.length).toBeGreaterThan(0);
    expect(new Set(calls.map((log) => log.origin))).toEqual(
      new Set(["test-lab"]),
    );
    expect(await hasDeveloperProxyCall()).toBe(false);
  });
});

describe("purchase-dispute", () => {
  it("captures $120, opens a dispute, then accepts the claim and refunds", async () => {
    const { steps } = await run("purchase-dispute");
    expect(steps.map((s) => s.label)).toEqual([
      "Order captured",
      "Buyer opened a dispute",
      "Claim accepted: capture refunded",
      "Dispute resolved buyer-favor",
    ]);

    const orderId = at(String(at(steps, 0).detail).split(" "), 0);
    const disputeId = String(at(steps, 1).detail);
    expect(disputeId).toMatch(/^PP-D-/);

    // Accepting the claim resolved the dispute AND reversed the capture.
    const { getDisputeById } = await import("@/lib/dispute-store");
    expect(await getDisputeById(disputeId)).toMatchObject({
      orderId,
      transactionId: `CAP-${orderId.slice(4)}`,
      status: "RESOLVED",
      lifeCycleStage: "CHARGEBACK",
      outcome: "RESOLVED_BUYER_FAVOUR",
      amount: 120,
    });
    expect((await store.getOrderById(orderId))?.status).toBe("REFUNDED");
  });
});

describe("inquiry-evidence-resolved", () => {
  it("tracks the shipment, answers the inquiry, and wins the claim", async () => {
    const { steps } = await run("inquiry-evidence-resolved");
    expect(steps.map((s) => s.label)).toEqual([
      "Order captured",
      "Shipment tracked: seller protection now ELIGIBLE",
      "Buyer opens an inquiry",
      "Message sent to the buyer",
      "Escalated to a claim",
      "Proof of fulfillment filed",
      "Resolved in your favor: no refund",
    ]);

    const orderId = at(String(at(steps, 0).detail).split(" "), 0);
    const disputeId = at(String(at(steps, 2).detail).split(" "), 0);
    const { getDisputeActivity, getDisputeById } =
      await import("@/lib/dispute-store");
    expect(await getDisputeById(disputeId)).toMatchObject({
      status: "RESOLVED",
      lifeCycleStage: "CHARGEBACK",
      outcome: "RESOLVED_SELLER_FAVOUR",
    });
    // The seller kept the money: no refund, and the capture still stands.
    expect((await store.getOrderById(orderId))?.status).toBe("COMPLETED");

    // The evidence is on file, with the tracking number that won the case.
    const activity = await getDisputeActivity(disputeId);
    expect(activity.filter((entry) => entry.kind === "EVIDENCE")).toMatchObject(
      [
        {
          evidenceType: "PROOF_OF_FULFILLMENT",
          trackingInfo: [
            { carrierName: "FEDEX", trackingNumber: "443844607820" },
          ],
        },
      ],
    );

    // …and the tracker that produced it is on the capture.
    const { captureHasShipment } = await import("@/lib/tracking-store");
    expect(await captureHasShipment(`CAP-${orderId.slice(4)}`)).toBe(true);
  });
});

describe("authorization-outcomes", () => {
  it("captures one authorization and voids the other", async () => {
    const { steps } = await run("authorization-outcomes");
    expect(steps.map((s) => s.label)).toEqual([
      "Order A authorized",
      "Authorization A captured",
      "Order B authorized",
      "Authorization B voided",
    ]);
    expect(at(steps, 3).detail).toBe("funds released");

    const authA = String(at(steps, 0).detail);
    const authB = String(at(steps, 2).detail);
    expect(authA).toMatch(/^AUTH-/);
    expect(at(steps, 1).detail).toBe(`CAP-${authA.slice(5)}`);

    const orderA = await store.getOrderById(`ORD-${authA.slice(5)}`);
    const orderB = await store.getOrderById(`ORD-${authB.slice(5)}`);
    expect(orderA).toMatchObject({
      status: "COMPLETED",
      amount: 250,
      intent: "AUTHORIZE",
    });
    expect(orderB).toMatchObject({
      status: "VOIDED",
      amount: 75,
      intent: "AUTHORIZE",
    });
  });
});

describe("failure-recovery", () => {
  it("walks async denial, hard decline, rate-limited retry, then a clean capture", async () => {
    const { steps } = await run("failure-recovery");
    expect(steps.map((s) => s.label)).toEqual([
      "Capture accepted but DECLINED",
      "Capture hard-failed 422 INSTRUMENT_DECLINED",
      "Rate-limited 429, retry succeeded",
      "Fresh order captured cleanly",
    ]);
    expect(at(steps, 1).detail).toContain("sync error, no webhook");

    const deniedId = at(String(at(steps, 0).detail).split(" "), 0);
    const declinedId = at(String(at(steps, 1).detail).split(" "), 0);
    const flakyId = at(String(at(steps, 2).detail).split(" "), 0);
    const freshId = String(at(steps, 3).detail);

    // .09 — the call was accepted, the payment declined.
    expect(await store.getOrderById(deniedId)).toMatchObject({
      status: "DECLINED",
      amount: 18.09,
    });
    // .19 — a synchronous 422 leaves the order APPROVED and recapturable.
    expect(await store.getOrderById(declinedId)).toMatchObject({
      status: "APPROVED",
      amount: 18.19,
    });
    // .29 — the retry after the 429 captured it.
    expect(await store.getOrderById(flakyId)).toMatchObject({
      status: "COMPLETED",
      amount: 18.29,
    });
    expect(await store.getOrderById(freshId)).toMatchObject({
      status: "COMPLETED",
      amount: 18,
    });
  });

  it("re-arms the transient failures for each new order", async () => {
    // The 429/500 scenarios fail once PER ORDER, so a second run must see
    // the same sequence rather than sailing through.
    const { steps } = await run("failure-recovery");
    expect(steps).toHaveLength(4);
    expect(at(steps, 2).label).toBe("Rate-limited 429, retry succeeded");
  });
});

/**
 * The four failure paths behind every sentence a developer reads when a run
 * stops: a refused token exchange, a step that answered something the story
 * cannot continue from, a body that is not JSON, and a proxy that never
 * answered at all (classified into its three causes, because reporting a
 * restarted dev server as a ten-second timeout sends the reader hunting for
 * a slow server that is not there).
 *
 * Asserted on the whole sentence, deliberately: this text is what the Test
 * Lab toast and the card show verbatim (components/dashboard/test-lab/
 * journeys-panel.tsx), so the words ARE the behavior.
 */
describe("what a developer reads when a run stops", () => {
  const CHAOS_ADVICE =
    "Chaos settings inject failures across the emulator: check Settings, " +
    "then run again.";

  /** An emulator-shaped refusal, which is what the sentences read from. */
  function refusal(status: number, name: string): Response {
    return new Response(JSON.stringify({ name }), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  let logged: MockInstance;

  beforeEach(() => {
    // The run logs the dropped cause; captured so the assertion can read it
    // and so a deliberate failure does not print over the suite's output.
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    logged.mockRestore();
  });

  it("names the status when the token exchange refuses", async () => {
    intercept = (_method, url) =>
      url.endsWith("/v1/oauth2/token")
        ? refusal(500, "INTERNAL_SERVER_ERROR")
        : null;

    const result = await journeys.runJourney("purchase-refund", {
      proxyBase: PROXY_BASE,
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe(
      `The token exchange answered 500 (INTERNAL_SERVER_ERROR). ${CHAOS_ADVICE}`,
    );
    // Nothing was authenticated, so the story never started.
    expect(result.steps).toEqual([]);
  });

  it("names the status, the issue and the step when one step refuses", async () => {
    intercept = (_method, url) =>
      url.endsWith("/refund") ? refusal(422, "CAPTURE_FULLY_REFUNDED") : null;

    const result = await journeys.runJourney("purchase-refund", {
      proxyBase: PROXY_BASE,
    });
    expect(result.error).toBe(
      `The refund answered 422 (CAPTURE_FULLY_REFUNDED). ${CHAOS_ADVICE}`,
    );
    // The steps it did finish are still reported, so the card shows how far
    // the story got rather than only that it stopped.
    expect(result.steps.map((s) => s.label)).toEqual([
      "Order created and approved",
      "Payment captured",
    ]);
    // And the terminal gets what the sentence left out: which scenario, how
    // far it got, and the cause.
    expect(logged).toHaveBeenCalledWith(
      "%s",
      "[paypal-emulator] the purchase-refund scenario stopped after 2 step(s), " +
        "last: Payment captured.",
      expect.any(Error),
    );
  });

  it("says the body was not JSON rather than reporting a timeout", async () => {
    intercept = (method, url) =>
      method === "POST" && url.endsWith("/v2/checkout/orders")
        ? new Response("<!doctype html><title>404</title>", { status: 200 })
        : null;

    const result = await journeys.runJourney("purchase-refund", {
      proxyBase: PROXY_BASE,
    });
    expect(result.error).toBe(
      "POST v2/checkout/orders answered 200 with a body that is not JSON, " +
        "which the emulator never sends. Run the scenario again, and open " +
        "the recorded call on API Requests if it happens twice.",
    );
  });

  it("blames an unreachable proxy on the dev server, not on a timeout", async () => {
    intercept = () => {
      // What undici throws when nothing is listening, message and all.
      throw new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") });
    };

    const result = await journeys.runJourney("purchase-refund", {
      proxyBase: PROXY_BASE,
    });
    expect(result.error).toBe(
      "PayPal Emulator could not reach its own proxy for POST v1/oauth2/token. " +
        "Check that the dev server is still running and send again.",
    );
  });

  it.each([
    ["direct", new DOMException("The operation was aborted", "TimeoutError")],
    [
      "wrapped",
      new TypeError("fetch failed", {
        cause: new DOMException("The operation was aborted", "TimeoutError"),
      }),
    ],
  ])(
    "calls a $0 deadline a deadline, and points at the injected latency",
    async (_shape, cause) => {
      intercept = () => {
        throw cause;
      };

      const result = await journeys.runJourney("purchase-refund", {
        proxyBase: PROXY_BASE,
      });
      expect(result.error).toBe(
        "POST v1/oauth2/token did not answer within 10 seconds, so the " +
          "scenario stopped there. A scenario's calls pass through the chaos " +
          "settings like any other call: lower the injected latency in " +
          "Settings, then run again.",
      );
    },
  );

  it("reports the redirect fence as a redirect, not as a dead server", async () => {
    intercept = () => {
      // The refusal `redirect: "error"` produces, as undici words it.
      throw new TypeError("fetch failed", {
        cause: new Error("unexpected redirect"),
      });
    };

    const result = await journeys.runJourney("purchase-refund", {
      proxyBase: PROXY_BASE,
    });
    expect(result.error).toBe(
      "POST v1/oauth2/token was answered by a redirect rather than by " +
        "PayPal Emulator's own proxy, so the scenario stopped instead of following " +
        "it. Check that nothing else is serving the port PayPal Emulator runs on, " +
        "then run the scenario again.",
    );
  });

  it("boundary: a throw with nothing to quote still names a next step", async () => {
    // A non-Error value is the one shape no step can phrase, which is why
    // "Journey failed" was almost never seen (#431). The seam is a STORE
    // write rather than `intercept`: every transport failure above already
    // arrives as an Error `transportFailure` worded, so the messageless path
    // is only reachable through one of the in-process steps.
    const broken = vi
      .spyOn(store, "upsertSubscriber")
      .mockImplementationOnce(() => {
        throw "the store vanished";
      });

    const result = await journeys.runJourney("subscriber-lifecycle", {
      proxyBase: PROXY_BASE,
    });

    expect(broken).toHaveBeenCalled();
    expect(result.success).toBe(false);
    // The step list is what the sentence sends them to, and it can legally
    // be EMPTY: this seam is the first write of the story, so the wording has
    // to survive "nothing completed" too.
    expect(result.steps).toEqual([]);
    expect(result.error).toBe(
      "PayPal Emulator could not finish that scenario. Run it again, and check the " +
        "step list on the card for how far it got.",
    );
  });
});
