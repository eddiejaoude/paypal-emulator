import { describe, expect, it } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { JourneyDetail } from "@/components/dashboard/journey-detail";
import { JourneysIndex } from "@/components/dashboard/journeys-index";
import {
  buildJourney,
  type Journey,
  type JourneyEvent,
  type JourneyOutcome,
  type JourneyStep,
} from "@/lib/journey-model";
import type { JourneySummary } from "@/lib/journey-store";

/**
 * A saved journey read back, and the row that points at it.
 *
 * Everything below is a claim about words a developer reads off history: the
 * outcome label, the sentence under it, the amount on the buyer's screen, and
 * the step number a failed row prints. None of it is reachable from the visual
 * or e2e projects for the reason journey-trace-table.test.tsx sets out: the
 * only states that hold a saved journey at all need real proxy traffic, which
 * writes payment rows into the one data directory the committed baselines are
 * of, and the four outcomes cannot all be recorded in one seeded run anyway.
 *
 * The tone assertions read a class name, which this file otherwise avoids. A
 * tone IS the observation there: the review finding was that a saved
 * incomplete journey wore the blue "PayPal Emulator is still listening" look on a page
 * that cannot listen, and colour is the only thing that carried it.
 */

const ORDER_ID = "ORD-7QX2M4";

const CREATE_ORDER: JourneyEvent = {
  id: "call-1",
  at: 0,
  durationMs: 84,
  from: "app",
  to: "paypal",
  viaPayPalEmulator: true,
  title: "Create order",
  request: { method: "POST", path: "/v2/checkout/orders" },
  status: "201",
  outcome: "success",
  summary: "Your application asked PayPal to create the order.",
  evidenceLabel: "Create order response",
  requestEvidence: { intent: "CAPTURE" },
  responseEvidence: { id: ORDER_ID, status: "CREATED" },
  experience: "checkout",
};

const CAPTURE: JourneyEvent = {
  id: "call-2",
  at: 1200,
  durationMs: 96,
  from: "app",
  to: "paypal",
  viaPayPalEmulator: true,
  title: "Capture order",
  request: { method: "POST", path: `/v2/checkout/orders/${ORDER_ID}/capture` },
  status: "201",
  outcome: "success",
  summary: "PayPal captured the payment.",
  evidenceLabel: "Capture order response",
  requestEvidence: {},
  responseEvidence: { status: "COMPLETED" },
  experience: "success",
};

const LISTENING: JourneyStep = {
  id: "listening",
  title: "PayPal Emulator is listening",
  why: "Nothing can be recorded until your application sends through PayPal Emulator's proxy.",
  state: "completed",
  focusEvent: -1,
  evidence: {
    label: "Session opened",
    fields: [{ name: "Recording id", value: "rec_1", mono: true }],
  },
};

const ORDER_CREATED: JourneyStep = {
  id: "order-created",
  title: "Order created",
  why: "The order is the record every later step is matched against.",
  state: "completed",
  focusEvent: 0,
  evidence: {
    label: "Create order response",
    fields: [{ name: "Order id", value: ORDER_ID, mono: true }],
  },
};

const CAPTURED: JourneyStep = {
  id: "captured",
  title: "Payment captured",
  why: "A captured payment is the money actually moving.",
  state: "completed",
  focusEvent: 1,
  evidence: {
    label: "Capture order response",
    fields: [{ name: "Status", value: "COMPLETED", mono: true }],
  },
};

/** The last step, with a record link so the panel body holds one control. */
const WEBHOOK_COMPLETED: JourneyStep = {
  id: "webhook",
  title: "Webhook received",
  why: "The webhook is how your application learns the payment completed.",
  state: "completed",
  focusEvent: 1,
  evidence: {
    label: "Webhook delivery",
    fields: [{ name: "Event type", value: "PAYMENT.CAPTURE.COMPLETED" }],
    record: { label: "Open the delivery", href: "/dashboard/webhooks" },
  },
};

const WEBHOOK_WAITING: JourneyStep = {
  id: "webhook",
  title: "Webhook received",
  why: "The webhook is how your application learns the payment completed.",
  state: "waiting",
  focusEvent: -1,
  pending: {
    state: "waiting",
    summary: "No delivery for this capture was recorded before it was saved.",
    steps: ["Sandbox delivery is asynchronous."],
  },
};

const HANDLER_NOT_CONFIGURED: JourneyStep = {
  id: "handler",
  title: "Handler answered",
  why: "Your handler is the half of the integration PayPal cannot prove.",
  state: "not-configured",
  focusEvent: -1,
  pending: {
    state: "not-configured",
    summary: "No forwarding target was set, so no handler answer could arrive.",
    steps: ["Set a forwarding target to record this step."],
  },
};

const CAPTURE_FAILED: JourneyStep = {
  id: "captured",
  title: "Payment captured",
  why: "A captured payment is the money actually moving.",
  state: "failed",
  focusEvent: 1,
  failure: {
    summary: "PayPal refused the capture: the order was already captured.",
    steps: ["Read the response below, then capture a fresh order."],
    evidence: {
      label: "Capture order response",
      fields: [{ name: "Issue", value: "ORDER_ALREADY_CAPTURED", mono: true }],
    },
  },
};

const CAPTURE_NOT_EXPECTED: JourneyStep = {
  id: "webhook",
  title: "Webhook received",
  why: "The webhook is how your application learns the payment completed.",
  state: "not-expected",
  focusEvent: -1,
  pending: {
    state: "not-expected",
    summary: "The capture never succeeded, so no delivery was ever due.",
    steps: ["A journey that gets past the failure is the one that tests this."],
  },
};

function saved(
  outcome: JourneyOutcome,
  steps: readonly JourneyStep[],
  overrides: Partial<Journey> = {},
): Journey {
  return {
    id: "jr_1",
    recordingId: "rec_1",
    source: "app",
    mode: "sandbox",
    status: "saved",
    title: "Checkout for 42.50 EUR, captured",
    startedAt: "2026-09-17T09:00:00.000Z",
    savedAt: "2026-09-17T09:05:00.000Z",
    amount: { value: "42.50", currency: "EUR" },
    focusOrderId: ORDER_ID,
    root: { kind: "order", id: ORDER_ID, label: "Order" },
    proxyBase: "http://127.0.0.1:4000/api/paypal",
    events: [CREATE_ORDER, CAPTURE],
    resources: [{ kind: "Order", id: ORDER_ID, focusEvent: 0 }],
    steps,
    otherRoots: [],
    outcome,
    ...overrides,
  };
}

const COMPLETE = saved("complete", [
  LISTENING,
  ORDER_CREATED,
  CAPTURED,
  WEBHOOK_COMPLETED,
]);

/** The chip a completed journey wears when the handler was never set up. */
const COMPLETE_UNOBSERVED = saved("complete", [
  LISTENING,
  ORDER_CREATED,
  CAPTURED,
  HANDLER_NOT_CONFIGURED,
]);

const FAILED = saved("failed", [
  LISTENING,
  ORDER_CREATED,
  CAPTURE_FAILED,
  CAPTURE_NOT_EXPECTED,
]);

const INCOMPLETE = saved(
  "incomplete",
  [LISTENING, ORDER_CREATED, CAPTURED, WEBHOOK_WAITING],
  { stoppedAt: { position: 4, title: "Webhook received" } },
);

/** The chip span behind a visible outcome label. */
function chipFor(label: string): HTMLElement {
  const word = screen.getAllByText(label)[0];
  const chip = word?.parentElement;
  if (!chip) throw new Error(`no chip around "${label}"`);
  return chip;
}

/** The 3px tone bar of the outcome card whose sentence starts with `text`. */
function bannerBar(text: RegExp): HTMLElement {
  const body = screen.getByText(text);
  const bar = body.previousElementSibling;
  if (!(bar instanceof HTMLElement)) throw new Error("no tone bar");
  return bar;
}

describe("a saved journey's outcome, in one word and one sentence", () => {
  it("reads complete when every step was checked", () => {
    render(<JourneyDetail journey={COMPLETE} arrived={false} />);

    expect(chipFor("Complete").textContent).toBe("Complete");
    expect(
      screen.getByText(
        "Complete. All 4 steps were checked from recorded evidence.",
      ),
    ).toBeTruthy();
  });

  it("names the handler nobody configured instead of a bare complete", () => {
    render(<JourneyDetail journey={COMPLETE_UNOBSERVED} arrived={false} />);

    // A complete journey is not necessarily a fully CHECKED one, and "Complete"
    // over a step PayPal Emulator could not observe is the claim #444 exists to stop.
    expect(chipFor("Complete, handler not configured").textContent).toBe(
      "Complete, handler not configured",
    );
    expect(
      screen.getByText(
        "Complete, handler not configured. 3 of 4 steps were checked from " +
          "recorded evidence, and nothing was left waiting: the rest could " +
          "not be observed in this recording.",
      ),
    ).toBeTruthy();
  });

  it("reads failed at the step that actually failed", () => {
    render(<JourneyDetail journey={FAILED} arrived={false} />);

    expect(chipFor("Failed at step 3 of 4").textContent).toBe(
      "Failed at step 3 of 4",
    );
    expect(
      screen.getByText(
        "Failed at step 3 of 4. Every step settled and step 3 of 4 failed: " +
          "Payment captured. The failure and its evidence are kept rather " +
          "than hidden.",
      ),
    ).toBeTruthy();
  });

  it("reads incomplete quietly, because history is not still listening", () => {
    render(<JourneyDetail journey={INCOMPLETE} arrived={false} />);

    expect(chipFor("Incomplete: 3 of 4").textContent).toBe(
      "Incomplete: 3 of 4",
    );
    expect(
      screen.getByText(
        "Incomplete: 3 of 4. It is labeled incomplete because step 4 of 4 " +
          "was still waiting when it was saved: Webhook received.",
      ),
    ).toBeTruthy();

    // The chip and the card agree, and neither wears the blue that means
    // "PayPal Emulator is still listening": nothing on this page can record.
    expect(chipFor("Incomplete: 3 of 4").className).not.toContain("blue");
    expect(bannerBar(/^Incomplete: 3 of 4\./).className).not.toContain("blue");

    // The step that was waiting says when it was waiting, so the word cannot
    // be read as a present tense.
    expect(screen.getAllByText("Waiting when saved").length).toBeGreaterThan(0);
  });
});

describe("a journey with steps that never settled (#1370)", () => {
  /** Failed at its last step, with one step before it never settled. */
  const FAILED_WITH_WAITING = saved("failed", [
    ORDER_CREATED,
    WEBHOOK_WAITING,
    CAPTURE_FAILED,
  ]);

  it("counts the unsettled steps instead of saying every step settled", () => {
    render(<JourneyDetail journey={FAILED_WITH_WAITING} arrived={false} />);

    expect(screen.queryByText(/Every step settled/)).toBeNull();
    expect(
      screen.getByText(
        "Failed at step 3 of 3. Step 3 of 3 failed: Payment captured, and 1 " +
          "other step was never settled by a record. The failure and its " +
          "evidence are kept rather than hidden.",
      ),
    ).toBeTruthy();
  });

  it("does not date a save an inspected journey never had", () => {
    render(
      <JourneyDetail
        journey={{
          ...FAILED_WITH_WAITING,
          status: "inspected",
          source: "unknown",
          recordingId: "",
          savedAt: undefined,
        }}
        arrived={false}
      />,
    );

    expect(screen.queryByText("Waiting when saved")).toBeNull();
    expect(screen.getAllByText("Not recorded").length).toBeGreaterThan(0);
  });

  it("reads an inspected incomplete journey in the present tense", () => {
    render(
      <JourneyDetail
        journey={{
          ...INCOMPLETE,
          status: "inspected",
          source: "unknown",
          recordingId: "",
          savedAt: undefined,
        }}
        arrived={false}
      />,
    );

    expect(
      screen.getByText(
        "Incomplete: 3 of 4. It is labeled incomplete because no record " +
          "PayPal Emulator holds settles step 4 of 4: Webhook received.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/when it was saved/)).toBeNull();
  });

  it("shows an inspected order's capture step why a delivery does not settle it", async () => {
    // Built by the model rather than written by hand, so the words asserted
    // are the ones lib/journey-model.ts gives an order no recorded call names.
    // The page replaces the model's bullets with its own, so the summary is
    // the one field that has to carry them.
    const journey = buildJourney({
      session: {
        id: ORDER_ID,
        recordingId: "",
        source: "unknown",
        mode: "offline",
        status: "inspected",
        startedAt: "2026-09-16T09:00:08.000Z",
        focusOrderId: ORDER_ID,
      },
      proxyBase: "http://localhost:2999/api/paypal",
      targetLabel: "Local emulator",
      forwardUrl: "http://localhost:3000/api/webhooks/paypal",
      calls: [],
      deliveries: [],
      resolvedRoots: [],
      order: { id: ORDER_ID, status: "DECLINED", amount: 79, currency: "USD" },
    });
    const user = userEvent.setup();
    render(<JourneyDetail journey={journey} arrived={false} />);

    await user.click(
      screen.getByRole("button", { name: /Capture completed or failed/ }),
    );
    const panel = screen.getByRole("region", {
      name: "Capture completed or failed",
    });
    expect(
      within(panel).getByText(
        "No capture call for this order is recorded, so this step cannot " +
          "say whether your application captured it. A delivery about a " +
          "capture is PayPal's account of it, so it settles the webhook " +
          "step instead.",
      ),
    ).toBeTruthy();
  });
});

describe("the saved announcement", () => {
  it("lands in a region that was already mounted and empty", async () => {
    render(<JourneyDetail journey={COMPLETE} arrived />);

    // The page's own live region is the first one in the document. A region
    // that arrives already holding its text is not reliably read out, which is
    // the entire case this announcement exists for.
    const region = screen.getAllByRole("status")[0];
    expect(region?.textContent).toBe("");

    await waitFor(() => expect(region?.textContent).toBe("Saved."));
  });

  it("does not announce the outcome card a second time", () => {
    render(<JourneyDetail journey={COMPLETE} arrived />);

    const card = screen.getByText(/^Saved\. Complete\./);
    // No role of its own: a card that mounts already holding "Saved." would be
    // a second, unreliable announcement of the first one.
    expect(card.closest("[role]")).toBeNull();
  });
});

describe("the saved step panel's scrolling body", () => {
  it("is in the tab order, because a region that scrolls has to be reachable", async () => {
    const user = userEvent.setup();
    render(<JourneyDetail journey={COMPLETE} arrived={false} />);

    const panel = screen.getByRole("region", { name: "Webhook received" });
    const body = panel.querySelector<HTMLElement>("[tabindex]");
    expect(body?.tabIndex).toBe(0);

    // Shift+Tab from the first control inside the body lands on the body
    // itself, which is what puts the scroller in the keyboard path.
    within(panel).getByRole("link", { name: "Open the delivery" }).focus();
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(body);
  });
});

describe("the buyer's screen", () => {
  it("shows the amount and the order this journey recorded", () => {
    render(<JourneyDetail journey={COMPLETE} arrived={false} />);

    const screenPanel = screen.getByRole("region", {
      name: "Customer experience",
    });
    expect(within(screenPanel).getByText("42.50 EUR")).toBeTruthy();
    expect(within(screenPanel).getByText(ORDER_ID)).toBeTruthy();

    // The invented storefront this panel used to draw: a hostname nobody
    // owns, a product nobody sold, and one price for every journey.
    expect(screen.queryByText(/northstar/i)).toBeNull();
    expect(screen.queryByText(/Trail shell jacket/)).toBeNull();
    expect(screen.queryByText(/\$84\.00/)).toBeNull();
  });

  it("follows the guide step the developer selects", async () => {
    const user = userEvent.setup();
    render(<JourneyDetail journey={COMPLETE} arrived={false} />);

    const experience = screen.getByRole("region", {
      name: "Customer experience",
    });
    expect(within(experience).getByText("Payment confirmed")).toBeTruthy();
    expect(
      within(experience).getByText("Step 4: Webhook received"),
    ).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /Order created/ }));
    expect(within(experience).getByText("Pay with PayPal")).toBeTruthy();
    expect(within(experience).getByText("Step 2: Order created")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /Payment captured/ }));
    expect(within(experience).getByText("Payment confirmed")).toBeTruthy();
    expect(
      within(experience).getByText("Step 3: Payment captured"),
    ).toBeTruthy();
  });

  it("asks for approval when the buyer-approved step is selected", async () => {
    const user = userEvent.setup();
    const approved: JourneyStep = {
      id: "approved",
      title: "Buyer approved",
      why: "Approval lets capture proceed.",
      state: "completed",
      focusEvent: 0,
      evidence: {
        label: "Approval",
        fields: [{ name: "Order", value: ORDER_ID, mono: true }],
      },
    };
    render(
      <JourneyDetail
        journey={saved(
          "incomplete",
          [LISTENING, ORDER_CREATED, approved, CAPTURED, WEBHOOK_WAITING],
          {
            stoppedAt: { position: 5, title: "Webhook received" },
            events: [{ ...CREATE_ORDER, experience: "approval" }],
          },
        )}
        arrived={false}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Buyer approved/ }));
    const experience = screen.getByRole("region", {
      name: "Customer experience",
    });
    expect(within(experience).getByText("Approve 42.50 EUR")).toBeTruthy();
    expect(within(experience).getByText("Step 3: Buyer approved")).toBeTruthy();
  });

  it("says the amount is unknown rather than printing a currency with no figure", () => {
    render(
      <JourneyDetail
        journey={saved(
          "complete",
          [LISTENING, ORDER_CREATED, CAPTURED, WEBHOOK_COMPLETED],
          { amount: undefined, events: [CREATE_ORDER] },
        )}
        arrived={false}
      />,
    );

    const screenPanel = screen.getByRole("region", {
      name: "Customer experience",
    });
    expect(within(screenPanel).getByText("unknown")).toBeTruthy();
    // No "$unknown", and no symbol standing in for a figure nothing recorded.
    expect(screenPanel.textContent).not.toContain("$");
  });
});

/* The list is the other half of a saved journey: the row a developer reads
   before opening one, and the empty page a fresh installation opens on. */

const FAILED_ROW: JourneySummary = {
  id: "jr_2",
  title: "Checkout for 42.50 EUR, capture rejected",
  source: "app",
  mode: "sandbox",
  outcome: "failed",
  /* A refused capture: two steps were checked, and the failure is at step 4.
     `completedSteps + 1` would print step 3, which is a step that passed. */
  completedSteps: 2,
  totalSteps: 6,
  failedPosition: 4,
  savedAt: "2026-09-17T09:05:00.000Z",
};

describe("the journeys list", () => {
  it("keeps three illustrative examples outside an empty recordings state", () => {
    render(<JourneysIndex journeys={[]} recording={null} />);

    expect(
      screen.getByRole("heading", { name: "No journeys recorded yet" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: "Example journeys" }),
    ).toBeTruthy();

    // The empty state still offers both recording paths. Static references do
    // not make history non-empty and use their own collision-free namespace.
    expect(
      screen
        .getByRole("link", { name: "Record your application" })
        .getAttribute("href"),
    ).toBe("/dashboard/journeys/record");
    expect(
      screen
        .getByRole("link", { name: "Try the example store" })
        .getAttribute("href"),
    ).toBe("/dashboard/journeys/record?source=example");

    const exampleLinks = screen
      .getAllByRole("link")
      .filter((link) =>
        link.getAttribute("href")?.startsWith("/dashboard/journeys/examples/"),
      );
    expect(exampleLinks).toHaveLength(3);
    expect(exampleLinks.map((link) => link.getAttribute("href"))).toEqual([
      "/dashboard/journeys/examples/successful-checkout",
      "/dashboard/journeys/examples/capture-rejected",
      "/dashboard/journeys/examples/webhook-retry-recovered",
    ]);
    expect(screen.getAllByText("Illustrative example")).toHaveLength(3);
  });

  it("keeps one saved recording separate from the three examples", () => {
    render(<JourneysIndex journeys={[FAILED_ROW]} recording={null} />);

    const recorded = screen.getByRole("link", {
      name: /^Checkout for 42\.50 EUR, capture rejected/,
    });
    expect(within(recorded).getByText("Failed at step 4 of 6")).toBeTruthy();
    expect(within(recorded).queryByText("Failed at step 3 of 6")).toBeNull();
    expect(recorded.getAttribute("href")).toBe("/dashboard/journeys/jr_2");
    expect(
      screen.getByRole("heading", { name: "Your recordings" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: "Example journeys" }),
    ).toBeTruthy();
    expect(
      screen
        .getAllByRole("link")
        .filter((link) =>
          link
            .getAttribute("href")
            ?.startsWith("/dashboard/journeys/examples/"),
        ),
    ).toHaveLength(3);
  });
});
