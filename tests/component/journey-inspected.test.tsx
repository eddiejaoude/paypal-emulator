import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { JourneyDetail } from "@/components/dashboard/journey-detail";
import {
  buildJourney,
  type Journey,
  type JourneyCall,
  type JourneyDelivery,
  type JourneyEvent,
  type JourneyResource,
} from "@/lib/journey-model";
import { SAMPLE_SUBSCRIBERS } from "@/lib/sample-ids";

/**
 * A journey whose root is not an order: the "Inspect" action #356 asks for on
 * a subscription, an invoice, a payout, a dispute or a webhook event.
 *
 * `Journey.steps` is empty for every one of those, because the six-step guide
 * is #444's CHECKOUT guide and says nothing true about a subscription. The
 * claims below are the ones that make the page honest rather than merely
 * rendered: no checklist and no verdict drawn from one, the trace and the
 * resource map kept, and the selected call's evidence reachable with the
 * keyboard alone.
 *
 * The retry assertions are here rather than in a fixture of their own because
 * this is where a developer meets a retried call: two rows carrying one
 * `PayPal-Request-Id`, which #283 stored and nothing read until now.
 */

const SUBSCRIPTION_ID = SAMPLE_SUBSCRIBERS.chen;
const REQUEST_ID = "REQ-9F2K";

const CREATE: JourneyEvent = {
  id: "call-1",
  at: 0,
  durationMs: 120,
  from: "app",
  to: "paypal",
  viaPayPalEmulator: true,
  title: "Create subscription",
  request: { method: "POST", path: "/v1/billing/subscriptions" },
  status: "201",
  statusLabel: "CREATED",
  outcome: "success",
  summary: "Your application asked PayPal to create a subscription.",
  evidenceLabel: "Create subscription response",
  requestEvidence: { plan_id: "P-5ML4271244454362" },
  responseEvidence: { id: SUBSCRIPTION_ID, status: "APPROVAL_PENDING" },
  experience: "checkout",
};

const FIRST_ATTEMPT: JourneyEvent = {
  id: "call-2",
  at: 400,
  durationMs: 90,
  from: "app",
  to: "paypal",
  viaPayPalEmulator: true,
  title: "Activate subscription",
  request: { method: "POST", path: `/v1/billing/subscriptions/activate` },
  status: "500",
  statusLabel: "INTERNAL_SERVER_ERROR",
  outcome: "error",
  summary: "PayPal answered the activation with a server error.",
  evidenceLabel: "Activate subscription response",
  requestEvidence: { reason: "Customer asked to resume" },
  responseEvidence: { name: "INTERNAL_SERVER_ERROR" },
  experience: "checkout",
  sharesRequestId: { requestId: REQUEST_ID, attempt: 1, of: 2 },
};

const SECOND_ATTEMPT: JourneyEvent = {
  id: "call-3",
  at: 900,
  durationMs: 110,
  from: "app",
  to: "paypal",
  viaPayPalEmulator: true,
  title: "Activate subscription",
  request: { method: "POST", path: `/v1/billing/subscriptions/activate` },
  status: "204",
  outcome: "success",
  summary: "PayPal accepted the activation on the second attempt.",
  evidenceLabel: "Activate subscription response",
  requestEvidence: { reason: "Customer asked to resume" },
  experience: "success",
  sharesRequestId: { requestId: REQUEST_ID, attempt: 2, of: 2 },
};

const RESOURCES: readonly JourneyResource[] = [
  /* An id read from api_log_resources, with no state a recorded call left
     behind: the shape every inspected non-checkout journey has. */
  { kind: "Subscription", id: SUBSCRIPTION_ID, focusEvent: 0 },
];

const INSPECTED: Journey = {
  id: SUBSCRIPTION_ID,
  recordingId: "",
  source: "unknown",
  mode: "sandbox",
  status: "inspected",
  title: `Subscription ${SUBSCRIPTION_ID}`,
  startedAt: "2026-09-17T09:00:00.000Z",
  root: {
    kind: "subscription",
    id: SUBSCRIPTION_ID,
    label: "Subscription",
  },
  proxyBase: "http://127.0.0.1:4000/api/paypal",
  events: [CREATE, FIRST_ATTEMPT, SECOND_ATTEMPT],
  resources: RESOURCES,
  steps: [],
  otherRoots: [],
  /* "complete" only because the type has no fourth value. Nothing may render
     it as a verdict: there was no checklist to complete. */
  outcome: "complete",
};

function renderInspected() {
  return render(<JourneyDetail journey={INSPECTED} arrived={false} />);
}

describe("an inspected journey with no checkout guide (#356)", () => {
  it("says what it is about instead of drawing a checklist", () => {
    renderInspected();

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      `Subscription ${SUBSCRIPTION_ID}`,
    );
    expect(
      screen.getByText(
        "Inspected from recorded evidence. The checkout guide belongs to a recorded checkout, so this journey shows its trace, its resources and its evidence instead.",
      ),
    ).toBeTruthy();

    // No stepper, no step panel, and no count or verdict read off one: six
    // checkout steps over a subscription is the unearned claim this work
    // exists to remove, and "Complete" is that claim in one word.
    expect(screen.queryByRole("list", { name: "Checkout guide" })).toBeNull();
    expect(screen.queryByText(/steps checked/)).toBeNull();
    expect(screen.queryByText(/of 6/)).toBeNull();
    expect(screen.queryByText("Complete")).toBeNull();
  });

  it("keeps the trace and names the resource the journey is about", () => {
    renderInspected();

    expect(
      screen.getByRole("list", { name: "Recorded journey events" }),
    ).toBeTruthy();
    // The id is recorded evidence even where no recorded call left the
    // subscription in a state, so the chip prints the id and reports the
    // state as unobserved rather than denying the id.
    expect(
      screen.getByRole("button", {
        name: new RegExp(`Subscription ${SUBSCRIPTION_ID}.*Not observed yet`),
      }),
    ).toBeTruthy();
  });

  it("opens on the first recorded call and follows the trace selection", async () => {
    const user = userEvent.setup();
    renderInspected();

    expect(screen.getByText("Recorded event 1 of 3")).toBeTruthy();
    expect(
      screen.getByText(
        "Your application asked PayPal to create a subscription.",
      ),
    ).toBeTruthy();

    // A path short enough to paint whole is named once, with no path segment.
    expect(
      screen.getByRole("button", {
        name: /^Create subscription, POST \/v1\/billing\/subscriptions, via PayPal Emulator, status 201 CREATED, at 0 ms$/,
      }),
    ).toBeTruthy();

    // A path too long for the pill is shortened on screen, so the name
    // carries the full path after the visible words.
    await user.click(
      screen.getByRole("button", {
        name: /^Activate subscription, POST \/\.\.\.\/activate, via PayPal Emulator, path \/v1\/billing\/subscriptions\/activate, status 204, Attempt 2 of 2 of one idempotent request, PayPal-Request-Id REQ-9F2K, at 900 ms$/,
      }),
    );

    expect(screen.getByText("Recorded event 3 of 3")).toBeTruthy();
    expect(
      screen.getByText("PayPal accepted the activation on the second attempt."),
    ).toBeTruthy();
    // The evidence itself, in #356's order.
    expect(screen.getByText("Activate subscription response")).toBeTruthy();
    expect(screen.getByText("Request")).toBeTruthy();
    // 204: nothing came back, and the drawer says so by having no response
    // part rather than by showing an empty one.
    expect(screen.queryByText("Response")).toBeNull();
  });

  // The status segment joins only the parts a call recorded, so a status
  // with no reason phrase (a 204) ends at its code rather than leaving a
  // space before the comma for a screen reader to pause on (#993).
  it.each([
    ["a labelled status", /, status 201 CREATED, at 0 ms$/],
    [
      "a labelled error status",
      /, status 500 INTERNAL_SERVER_ERROR, Attempt 1 of 2 /,
    ],
    ["an unlabelled status", /, status 204, Attempt 2 of 2 /],
  ])("names %s with no space before the comma", (_case, name) => {
    renderInspected();

    expect(screen.getAllByRole("button", { name })).toHaveLength(1);
  });

  // Wider than the status segment on purpose: any empty part of a joined
  // name leaves the same space before a comma, and the same pause, whichever
  // segment it is (#993).
  it("leaves no space before a comma in any trace name", () => {
    renderInspected();

    expect(screen.queryAllByRole("button", { name: / ,/ })).toHaveLength(0);
  });

  it("drives the evidence panel from the keyboard alone", async () => {
    const user = userEvent.setup();
    renderInspected();

    screen.getByRole("button", { name: /^Create subscription,/ }).focus();
    await user.tab();
    await user.keyboard("{Enter}");

    expect(screen.getByText("Recorded event 2 of 3")).toBeTruthy();
    expect(
      screen.getByText("PayPal answered the activation with a server error."),
    ).toBeTruthy();
  });

  it("says a retried call is one idempotent request, in words", async () => {
    const user = userEvent.setup();
    renderInspected();

    // Visible on the row itself, so the pair does not read as two charges.
    expect(
      screen.getAllByText("Attempt 2 of 2 of one idempotent request"),
    ).toHaveLength(1);
    // And in the row's accessible name, with the key itself.
    expect(
      screen.getByRole("button", {
        name: new RegExp(
          `Attempt 2 of 2 of one idempotent request, PayPal-Request-Id ${REQUEST_ID}`,
        ),
      }),
    ).toBeTruthy();

    // The table equivalent carries the same fact in the cell that holds the
    // request the key was sent with.
    await user.click(
      screen.getByRole("button", { name: "Show the trace as a table" }),
    );
    const row = screen.getByRole("row", {
      name: new RegExp(`Attempt 1 of 2 of one idempotent request`),
    });
    expect(within(row).getAllByRole("cell")[3]?.textContent).toBe(
      "POST /v1/billing/subscriptions/activateAttempt 1 of 2 of one idempotent request",
    );
  });
});

describe("what an evidence panel calls a call's time (#1398)", () => {
  /* Built by the model from recorded evidence rather than written as
     events, so each label is the one its projection really gives a call.
     An inspected trace places a call when it went out (createdAt minus its
     round trip, #1393), and a checkout places it when it was recorded. One
     label cannot be true of both. */
  const STARTED_AT = "2026-09-17T09:00:00.000Z";
  const ORDER_ID = "8XJ4517413602293K";

  function after(ms: number): string {
    return new Date(Date.parse(STARTED_AT) + ms).toISOString();
  }

  function recordedCall(
    call: Pick<JourneyCall, "id" | "path" | "createdAt" | "durationMs"> &
      Partial<JourneyCall>,
  ): JourneyCall {
    return {
      method: "POST",
      status: 201,
      target: "emulator",
      requestHeaders: {},
      requestBody: "",
      responseBody: "",
      refs: [],
      ...call,
    };
  }

  /** A cancel the proxy recorded at 90 ms, after a 6 ms round trip. */
  function cancelCall(
    timing: Pick<JourneyCall, "createdAt" | "durationMs"> = {
      createdAt: after(90),
      durationMs: 6,
    },
  ): JourneyCall {
    return recordedCall({
      id: "log-cancel",
      path: `/v1/billing/subscriptions/${SUBSCRIPTION_ID}/cancel`,
      status: 204,
      refs: [{ id: SUBSCRIPTION_ID, kind: "subscription", source: "path" }],
      ...timing,
    });
  }

  /* Stamped while the cancel was still in flight, which is the gap #1393
     placed the call before. A delivery is placed where it was received. */
  const CANCELLED: JourneyDelivery = {
    id: "WH-1398-CANCELLED",
    type: "BILLING.SUBSCRIPTION.CANCELLED",
    receivedAt: after(87),
    resourceId: SUBSCRIPTION_ID,
    verification: "paypal-emulator-signed",
    origin: "local",
    forwarded: false,
    attempts: [],
    rawBody: JSON.stringify({
      id: "WH-1398-CANCELLED",
      event_type: "BILLING.SUBSCRIPTION.CANCELLED",
      resource: { id: SUBSCRIPTION_ID, status: "CANCELLED" },
    }),
    headers: {},
  };

  function inspected(
    calls: readonly JourneyCall[],
    deliveries: readonly JourneyDelivery[] = [],
  ): Journey {
    return buildJourney({
      session: {
        id: SUBSCRIPTION_ID,
        recordingId: "",
        source: "unknown",
        mode: "offline",
        status: "inspected",
        startedAt: STARTED_AT,
      },
      proxyBase: "http://127.0.0.1:4000/api/paypal",
      targetLabel: "Local emulator",
      forwardUrl: null,
      calls,
      deliveries,
      resolvedRoots: [],
      root: {
        kind: "subscription",
        id: SUBSCRIPTION_ID,
        label: "Subscription",
      },
    });
  }

  /** A saved checkout whose create order the proxy recorded at 90 ms. */
  function checkout(): Journey {
    return buildJourney({
      session: {
        id: "jr_1398",
        recordingId: "rec_1398",
        source: "app",
        mode: "offline",
        status: "saved",
        startedAt: STARTED_AT,
        focusOrderId: ORDER_ID,
      },
      proxyBase: "http://127.0.0.1:4000/api/paypal",
      targetLabel: "Local emulator",
      forwardUrl: null,
      calls: [
        recordedCall({
          id: "log-create",
          path: "/v2/checkout/orders",
          createdAt: after(90),
          durationMs: 6,
          responseBody: JSON.stringify({
            id: ORDER_ID,
            status: "CREATED",
            purchase_units: [
              { amount: { currency_code: "USD", value: "84.00" } },
            ],
          }),
          refs: [{ id: ORDER_ID, kind: "order", source: "response" }],
        }),
      ],
      deliveries: [],
      resolvedRoots: [],
    });
  }

  /** The value beside `name` in the panel's evidence table, or null. */
  function field(panel: HTMLElement, name: string): string | null {
    const term = within(panel)
      .queryAllByRole("term")
      .find((candidate) => candidate.textContent === name);
    return term ? (term.nextElementSibling?.textContent ?? null) : null;
  }

  it("says an inspected call was sent at the time its row is placed, beside its round trip", async () => {
    const user = userEvent.setup();
    render(
      <JourneyDetail
        journey={inspected([cancelCall()], [CANCELLED])}
        arrived={false}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: /^POST cancel, .*, at 84 ms$/ }),
    );

    const panel = screen.getByRole("region", { name: "POST cancel" });
    expect(field(panel, "Sent at")).toBe("84 ms");
    expect(field(panel, "Round trip")).toBe("6 ms");
    // 84 ms is when it went out. The proxy recorded it at 90 ms, so a
    // "Recorded at" here would be a round trip early.
    expect(field(panel, "Recorded at")).toBeNull();
  });

  it("keeps Recorded at on a delivery in the same trace, which is placed where it was received", async () => {
    const user = userEvent.setup();
    render(
      <JourneyDetail
        journey={inspected([cancelCall()], [CANCELLED])}
        arrived={false}
      />,
    );

    await user.click(
      screen.getByRole("button", {
        name: /^Webhook received and verified, BILLING\.SUBSCRIPTION\.CANCELLED, at 87 ms$/,
      }),
    );

    const panel = screen.getByRole("region", {
      name: "Webhook received and verified",
    });
    expect(field(panel, "Recorded at")).toBe("87 ms");
    expect(field(panel, "Sent at")).toBeNull();
  });

  it.each([
    {
      boundary: "a round trip longer than the time since the start",
      timing: { createdAt: after(3), durationMs: 40 },
      sentAt: "0 ms",
      roundTrip: "40 ms",
    },
    {
      boundary: "a round trip of 0 ms, which prints no round trip",
      timing: { createdAt: after(90), durationMs: 0 },
      sentAt: "90 ms",
      roundTrip: null,
    },
    {
      boundary: "a call sent a second or more into the journey",
      timing: { createdAt: after(2500), durationMs: 1200 },
      sentAt: "1.3 s",
      roundTrip: "1.2 s",
    },
  ])(
    "says Sent at for an inspected call with $boundary",
    ({ timing, sentAt, roundTrip }) => {
      render(
        <JourneyDetail
          journey={inspected([cancelCall(timing)])}
          arrived={false}
        />,
      );

      // The only event, so the panel opens on it.
      const panel = screen.getByRole("region", { name: "POST cancel" });
      expect(field(panel, "Sent at")).toBe(sentAt);
      expect(field(panel, "Round trip")).toBe(roundTrip);
      expect(field(panel, "Recorded at")).toBeNull();
    },
  );

  it("leaves a checkout's call where it was recorded, with no Sent at anywhere", async () => {
    const user = userEvent.setup();
    render(<JourneyDetail journey={checkout()} arrived={false} />);

    // At createdAt, not createdAt minus the round trip: the checkout
    // projection is the one #1393 did not move.
    const row = screen.getByRole("button", {
      name: /^Create order, .*, at 90 ms$/,
    });
    expect(screen.queryByText("Sent at")).toBeNull();

    await user.click(row);

    expect(screen.queryByText("Sent at")).toBeNull();
  });
});
