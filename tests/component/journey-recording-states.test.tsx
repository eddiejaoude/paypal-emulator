import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { JourneyRecording } from "@/components/dashboard/journey-recording";
import {
  SOURCES,
  type Journey,
  type JourneyEvent,
  type JourneyStep,
} from "@/lib/journey-model";

/**
 * The states the live recording page holds that no screenshot can reach: an
 * action in flight, the discard confirm, the second-checkout question, and the
 * live region that has to survive a session ending under the developer.
 *
 * A component test rather than an e2e one for the reason
 * journey-trace-table.test.tsx gives at length: every one of these states
 * needs an open session with real proxy traffic behind it, which writes
 * payment rows into the one data directory the committed visual baselines are
 * of. The in-flight states need more than that — they only exist between a
 * click and a Server Action's answer, which nothing outside this process can
 * hold still.
 *
 * So the action boundary is stubbed exactly as journey-recording-guard.test.tsx
 * stubs it, and each test hands back a promise it settles itself. What is
 * asserted is what a developer or a screen reader observes: the word on the
 * control, the role of the thing that asks a question, where focus is, and
 * which node the announcement lands in.
 */

const router = { push: vi.fn(), refresh: vi.fn() };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
}));
vi.mock("@/app/actions/journey-recording", () => ({
  discardRecordingAction: vi.fn(),
  keepSeparateAction: vi.fn(),
  saveRecordingAction: vi.fn(),
  startRecordingAction: vi.fn(),
  switchFocusAction: vi.fn(),
}));

import {
  discardRecordingAction,
  saveRecordingAction,
  startRecordingAction,
} from "@/app/actions/journey-recording";

/** An action's answer, withheld until a test decides the click has landed. */
function deferred<T>(): { promise: Promise<T>; settle: (value: T) => void } {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

const CREATE_ORDER: JourneyEvent = {
  id: "call-1",
  at: 0,
  durationMs: 84,
  from: "app",
  to: "paypal",
  viaStudio: true,
  title: "Create order",
  request: { method: "POST", path: "/v2/checkout/orders" },
  status: "201",
  statusLabel: "CREATED",
  outcome: "success",
  summary: "Your application asked PayPal to create the order.",
  evidenceLabel: "Create order response",
  requestEvidence: { intent: "CAPTURE" },
  responseEvidence: { id: "ORD-7QX2M4", status: "CREATED" },
  experience: "checkout",
};

const CAPTURE: JourneyEvent = {
  id: "call-2",
  at: 1200,
  durationMs: 96,
  from: "app",
  to: "paypal",
  viaStudio: true,
  title: "Capture order",
  request: { method: "POST", path: "/v2/checkout/orders/ORD-7QX2M4/capture" },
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
  title: "Studio is listening",
  why: "Nothing can be recorded until your application sends through Studio's proxy.",
  state: "completed",
  focusEvent: -1,
  evidence: {
    label: "Session opened",
    fields: [{ name: "Recording id", value: "rec_1", mono: true }],
  },
};

/** A guide with one step still waiting: the shape a live session holds. */
const STEPS: readonly JourneyStep[] = [
  LISTENING,
  {
    id: "order-created",
    title: "Order created",
    why: "The order is the record every later step is matched against.",
    state: "completed",
    focusEvent: 0,
    evidence: {
      label: "Create order response",
      fields: [{ name: "Order id", value: "ORD-7QX2M4", mono: true }],
      payload: { response: { id: "ORD-7QX2M4" } },
    },
  },
  {
    id: "captured",
    title: "Payment captured",
    why: "A captured payment is the money actually moving.",
    state: "completed",
    focusEvent: 1,
    evidence: {
      label: "Capture order response",
      fields: [{ name: "Status", value: "COMPLETED", mono: true }],
      payload: { response: { status: "COMPLETED" } },
    },
  },
  {
    id: "webhook",
    title: "Webhook received",
    why: "The webhook is how your application learns the payment completed.",
    state: "waiting",
    focusEvent: -1,
    pending: {
      state: "waiting",
      summary:
        "No delivery for this capture has been recorded yet. Studio keeps the step waiting rather than inventing a verdict.",
      action: { label: "Open webhooks", href: "/dashboard/webhooks" },
      steps: ["Sandbox delivery is asynchronous, so this can take a minute."],
    },
  },
];

/**
 * The guide a session that has recorded nothing holds: Studio is listening,
 * and the create order it is listening FOR has not arrived. Kept separate
 * because the four-step fixture above claims three settled steps, which no
 * session with an empty trace could honestly claim.
 */
const FRESH_STEPS: readonly JourneyStep[] = [
  LISTENING,
  {
    id: "order-created",
    title: "Order created",
    why: "The order is the record every later step is matched against.",
    state: "waiting",
    focusEvent: -1,
    pending: {
      state: "waiting",
      summary:
        "No create order call has reached Studio's proxy yet, so there is nothing to match.",
      steps: ["Check out in your application to record the first call."],
    },
  },
];

function recording(overrides: Partial<Journey> = {}): Journey {
  return {
    id: "jr_1",
    recordingId: "rec_1",
    source: "app",
    mode: "sandbox",
    status: "recording",
    title: "Checkout for 42.50 EUR, in progress",
    startedAt: "2026-09-17T09:00:00.000Z",
    proxyBase: "http://127.0.0.1:4000/api/paypal",
    events: [CREATE_ORDER, CAPTURE],
    resources: [{ kind: "Order", id: "ORD-7QX2M4", focusEvent: 0 }],
    steps: STEPS,
    otherRoots: [],
    outcome: "incomplete",
    ...overrides,
  };
}

function renderRecording(journey: Journey | null, initialSource = "app") {
  return render(
    <JourneyRecording
      journey={journey}
      sources={SOURCES}
      mode="sandbox"
      initialSource={initialSource as Journey["source"]}
    />,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("the source chooser's radios (#444)", () => {
  it("is named by its source label and described by what that source proves", () => {
    renderRecording(null);

    // The label element wraps the whole card, so left alone each radio's name
    // is the label, the recommendation, the coverage claim and the description
    // read together: about fifty words, three times over when arrowing through
    // the group. The name is the label alone, and the description carries the
    // claim #444 requires to travel with a source wherever the source appears:
    // a coverage sentence that exists only as visible text never reaches a
    // screen reader arrowing the group.
    for (const source of SOURCES) {
      expect(
        screen.getByRole("radio", {
          name: source.label,
          description: `${source.coverage} ${source.description}`,
        }),
      ).toBeTruthy();
    }

    expect(screen.getAllByRole("radio")).toHaveLength(SOURCES.length);
    // The claim is in the description, never in the name.
    expect(
      screen.queryByRole("radio", { name: /Proves Studio and PayPal/ }),
    ).toBeNull();
    // The recommendation is in neither: "Fastest" is a nudge about which
    // option to pick, not a fact about the option, and it was the loudest of
    // the words that made the name unusable.
    for (const source of SOURCES) {
      const recommendation = new RegExp(source.recommendation);
      expect(screen.queryByRole("radio", { name: recommendation })).toBeNull();
      expect(
        screen.queryByRole("radio", { description: recommendation }),
      ).toBeNull();
    }
  });

  it("opens on the source the record route resolved from the query", () => {
    renderRecording(null, "example");

    expect(
      screen.getByRole<HTMLInputElement>("radio", { name: "Example store" })
        .checked,
    ).toBe(true);
    expect(
      screen.getByRole<HTMLInputElement>("radio", { name: "My application" })
        .checked,
    ).toBe(false);
  });
});

describe("a session control while its action is in flight", () => {
  it("says what it is starting", async () => {
    const user = userEvent.setup();
    const start = deferred<{ success: boolean }>();
    vi.mocked(startRecordingAction).mockReturnValue(start.promise);
    renderRecording(null);

    await user.click(screen.getByRole("button", { name: "Start recording" }));

    expect(
      await screen.findByRole("button", { name: "Starting recording…" }),
    ).toBeTruthy();

    start.settle({ success: true });
    await waitFor(() =>
      expect(router.push).toHaveBeenCalledWith("/dashboard/journeys/record"),
    );
  });

  it("says what it is saving, and keeps saying it while the page leaves", async () => {
    const user = userEvent.setup();
    const save = deferred<{ success: boolean }>();
    vi.mocked(saveRecordingAction).mockReturnValue(save.promise);
    renderRecording(recording());

    await user.click(screen.getByRole("button", { name: "Save journey" }));

    expect(
      await screen.findByRole("button", { name: "Saving journey…" }),
    ).toBeTruthy();

    save.settle({ success: true });
    await waitFor(() =>
      expect(router.push).toHaveBeenCalledWith(
        "/dashboard/journeys/jr_1?saved=1",
      ),
    );
    // The journey is saved and the page is on its way to it, so the control
    // must not offer a second save on the way out.
    expect(
      screen.getByRole("button", { name: "Saving journey…" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save journey" })).toBeNull();
  });

  it("says what it is discarding", async () => {
    const user = userEvent.setup();
    const discard = deferred<{ success: boolean }>();
    vi.mocked(discardRecordingAction).mockReturnValue(discard.promise);
    renderRecording(recording());

    await user.click(screen.getByRole("button", { name: "Discard recording" }));
    await user.click(screen.getByRole("button", { name: "Discard recording" }));

    expect(
      await screen.findByRole("button", { name: "Discarding recording…" }),
    ).toBeTruthy();

    discard.settle({ success: true });
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(
        "Recording discarded.",
      ),
    );
  });
});

describe("the discard confirm", () => {
  it("is a dialog named by its prompt rather than an assertive alert", async () => {
    const user = userEvent.setup();
    renderRecording(recording());

    await user.click(screen.getByRole("button", { name: "Discard recording" }));

    // A question with controls speaks as a dialog. role="alert" here would
    // interrupt as loudly as a failure, which the house voice reserves for one.
    expect(
      screen.getByRole("alertdialog", {
        name: "Discard this recording? Its 2 recorded events will not be kept.",
      }),
    ).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("counts what a single recorded event would cost", async () => {
    const user = userEvent.setup();
    renderRecording(recording({ events: [CREATE_ORDER] }));

    await user.click(screen.getByRole("button", { name: "Discard recording" }));

    expect(
      screen.getByRole("alertdialog", {
        name: "Discard this recording? Its 1 recorded event will not be kept.",
      }),
    ).toBeTruthy();
  });

  it("says nothing is at stake when nothing has been recorded", async () => {
    const user = userEvent.setup();
    renderRecording(
      recording({ events: [], resources: [], steps: FRESH_STEPS }),
    );

    await user.click(screen.getByRole("button", { name: "Discard recording" }));

    // The prompt exists to say what is lost, so a session that has recorded
    // nothing must not ask about "0 recorded events".
    expect(
      screen.getByRole("alertdialog", {
        name: "Discard this recording? Nothing has been recorded yet.",
      }),
    ).toBeTruthy();
  });

  it("opens on the safe answer and returns focus to the trigger on Escape", async () => {
    const user = userEvent.setup();
    renderRecording(recording());

    const trigger = screen.getByRole("button", { name: "Discard recording" });
    await user.click(trigger);

    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Keep recording" }),
    );

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Discard recording" }),
    );
  });
});

describe("a second checkout recorded in the same session", () => {
  it("asks as a status, with both answers named", () => {
    renderRecording(
      recording({
        otherRoots: [
          {
            orderId: "ORD-9LM3P8",
            callId: "call-3",
            createdAt: "2026-09-17T09:02:00.000Z",
          },
        ],
      }),
    );

    const question = screen.getByText(/^A second create order request arrived/);
    // Polite, not assertive: nothing has gone wrong, and neither checkout has
    // borrowed the other's evidence while the developer decides.
    expect(question.closest("[role]")?.getAttribute("role")).toBe("status");
    expect(screen.queryByRole("alert")).toBeNull();

    expect(
      screen.getByRole("button", { name: "Keep it as a separate journey" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Switch focus to the new checkout" }),
    ).toBeTruthy();
  });
});

describe("the session live region", () => {
  it("mounts empty on the chooser rather than arriving with its text", () => {
    renderRecording(null);

    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("is the same node after the session it was announcing has gone", async () => {
    const user = userEvent.setup();
    const discard = deferred<{ success: boolean }>();
    vi.mocked(discardRecordingAction).mockReturnValue(discard.promise);
    const { rerender } = renderRecording(recording());

    const region = screen.getByRole("status");
    expect(region.textContent).toBe(
      "3 of 4 steps checked. Waiting for Webhook received.",
    );

    await user.click(screen.getByRole("button", { name: "Discard recording" }));
    await user.click(screen.getByRole("button", { name: "Discard recording" }));
    discard.settle({ success: true });

    // The server has no open session now, so the page comes back as the
    // chooser: a live region mounted inside that branch would be a NEW node,
    // and a region that arrives already holding its text is not announced.
    rerender(
      <JourneyRecording
        journey={null}
        sources={SOURCES}
        mode="sandbox"
        initialSource="app"
      />,
    );

    await waitFor(() =>
      expect(region.textContent).toBe(
        "Recording discarded. Its 2 recorded events were not kept. Choose a source to record another journey.",
      ),
    );
    expect(screen.getByRole("status")).toBe(region);
  });
});

describe("the elapsed stat", () => {
  it("is hidden until a call has been recorded", () => {
    renderRecording(
      recording({ events: [], resources: [], steps: FRESH_STEPS }),
    );

    // Nothing recorded, so the count line stands alone: no elapsed figure
    // beside it measuring a session that has seen no call.
    expect(screen.getByRole("status").textContent).toBe(
      "1 of 2 steps checked. Waiting for Order created.",
    );
    expect(screen.queryByText(/Elapsed/)).toBeNull();
  });

  it("names what the time is once there is one", () => {
    renderRecording(recording());

    // "1.3 s" alone read as a stat with no subject.
    expect(screen.getByText("Elapsed 1.3 s")).toBeTruthy();
  });
});

describe("the step panel's scrolling body", () => {
  it("is in the tab order, because a region that scrolls has to be reachable", async () => {
    const user = userEvent.setup();
    renderRecording(recording());

    const panel = screen.getByRole("region", { name: "Webhook received" });
    const body = panel.querySelector<HTMLElement>("[tabindex]");
    expect(body?.tabIndex).toBe(0);
    // Reachable AND visible once reached: focus with no ring is focus a
    // sighted keyboard user cannot follow.
    expect(body?.className).toContain("focus-visible:outline-blue-500");

    // Shift+Tab from the first control inside the body lands on the body
    // itself, which is what puts it in the keyboard path to its own scroller.
    screen.getByRole("link", { name: "Open webhooks" }).focus();
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(body);
  });
});
