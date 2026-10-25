import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { JourneyDetail } from "@/components/dashboard/journey-detail";
import type {
  Journey,
  JourneyEvent,
  JourneyResource,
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
