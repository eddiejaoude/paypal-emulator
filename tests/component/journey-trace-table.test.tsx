import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { JourneyTrace } from "@/components/dashboard/journey-visuals";
import type { JourneyEvent, JourneyResource } from "@/lib/journey-model";

/**
 * The trace's table equivalent (#356 "a semantic list or table equivalent for
 * assistive technology", measured as still missing by #448).
 *
 * A component test rather than a screenshot or an e2e assertion, for a reason
 * the visual project cannot get around: the only states of this surface that
 * hold a trace at all are a live recording and a saved journey, and both
 * require real proxy traffic, which writes payment rows into the one data dir
 * whose untouched seed the committed Overview and payments baselines are of
 * (the measurement is in e2e/visual.spec.ts, above the two journey tests). So
 * nothing in the e2e suite can put a populated trace under a pixel gate, and
 * the claims below — real table semantics, the same recorded facts, one
 * control per event, Enter selecting the same row the pill selects — are the
 * ones a reviewer would otherwise have to take on trust.
 *
 * The fixtures are `JourneyEvent`s, the same shape lib/journey-model.ts
 * projects from recorded evidence, because the whole claim of the equivalent
 * is that it reads the events the lanes are drawn from and invents nothing.
 */

const CREATE: JourneyEvent = {
  id: "call-1",
  at: 0,
  durationMs: 84,
  from: "app",
  to: "paypal",
  viaPayPalEmulator: true,
  title: "Create order",
  request: { method: "POST", path: "/v2/checkout/orders" },
  status: "201",
  statusLabel: "CREATED",
  outcome: "success",
  summary: "Your application asked PayPal to create an order.",
  evidenceLabel: "Create order response",
  requestEvidence: { intent: "CAPTURE" },
  experience: "checkout",
  touches: [{ kind: "Order", to: "CREATED", voice: "api", tone: "green" }],
};

/** Far enough after the create to earn a waiting band of its own. */
const WEBHOOK: JourneyEvent = {
  id: "delivery-1",
  at: 2400,
  from: "paypal",
  to: "paypalEmulator",
  title: "Webhook received",
  detail: "PAYMENT.CAPTURE.COMPLETED",
  outcome: "success",
  summary: "PayPal delivered the capture webhook to PayPal Emulator.",
  evidenceLabel: "Webhook payload",
  requestEvidence: { event_type: "PAYMENT.CAPTURE.COMPLETED" },
  experience: "success",
  touches: [
    {
      kind: "Webhook",
      from: "Received",
      to: "Forwarded",
      voice: "paypalEmulator",
      tone: "green",
    },
  ],
};

/** A row that records that something did NOT happen: no request, no status. */
const ABSENT: JourneyEvent = {
  id: "handler-missing",
  at: 2400,
  from: "paypalEmulator",
  to: "app",
  title: "Application handler",
  outcome: "missing",
  summary: "No forward target is configured, so nothing was delivered.",
  evidenceLabel: "Forwarding attempt",
  requestEvidence: {},
  experience: "success",
  touches: [
    {
      kind: "Handler",
      to: "Not configured",
      voice: "paypalEmulator",
      tone: "amber",
      absent: true,
    },
  ],
};

const EVENTS: readonly JourneyEvent[] = [CREATE, WEBHOOK, ABSENT];

const RESOURCES: readonly JourneyResource[] = [
  { kind: "Order", id: "ORD-4KJ2M9", focusEvent: 0 },
];

function renderTrace(selectedIndex = 0) {
  const onSelect = vi.fn<(index: number) => void>();
  render(
    <JourneyTrace
      events={EVENTS}
      selectedIndex={selectedIndex}
      selectedKinds={new Set<string>()}
      onSelect={onSelect}
      resources={RESOURCES}
      onSelectResource={() => {}}
    />,
  );
  return { onSelect };
}

it("shows fifty percent more trace height before vertical scrolling", () => {
  const { container } = render(
    <JourneyTrace
      events={EVENTS}
      selectedIndex={0}
      selectedKinds={new Set<string>()}
      onSelect={() => {}}
      resources={RESOURCES}
      onSelectResource={() => {}}
    />,
  );
  expect(container.querySelector("[data-trace-stage]")?.className).toContain(
    "h-[618px]",
  );
});

function toggle() {
  return screen.getByRole("button", { name: "Show the trace as a table" });
}

describe("the trace's table equivalent (#356)", () => {
  it("is a disclosure, so the lanes and the table are never both present", async () => {
    const user = userEvent.setup();
    renderTrace();

    // Closed, and saying so.
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("table")).toBeNull();

    await user.click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("table")).toBeTruthy();
    // The lanes are gone rather than hidden: an always-present copy would put
    // a second control with the same name in the tab order, which is what
    // e2e/journey-recording.spec.ts matches a trace row by.
    expect(
      screen.queryByRole("list", { name: "Recorded journey events" }),
    ).toBeNull();

    await user.click(toggle());
    expect(screen.queryByRole("table")).toBeNull();
    expect(
      screen.getByRole("list", { name: "Recorded journey events" }),
    ).toBeTruthy();
  });

  it("names exactly one control per recorded event in either presentation", async () => {
    const user = userEvent.setup();
    renderTrace();

    expect(
      screen.getAllByRole("button", { name: /^Create order,/ }),
    ).toHaveLength(1);
    await user.click(toggle());
    expect(screen.getAllByRole("row", { name: /^Create order,/ })).toHaveLength(
      1,
    );
    expect(
      screen.queryAllByRole("button", { name: /^Create order,/ }),
    ).toHaveLength(0);
  });

  it("carries real table semantics: scoped column headers and a row header", async () => {
    const user = userEvent.setup();
    renderTrace();
    await user.click(toggle());

    const table = screen.getByRole("table");
    // A real <table>, not role= decoration on divs: wrong ARIA is worse than
    // none, and a div tree that claims the role loses it the moment a
    // `display` is applied.
    expect(table.tagName).toBe("TABLE");
    expect(table.querySelector("caption")?.textContent).toBe(
      "Recorded journey events. Select a row to inspect its evidence.",
    );

    const columns = within(table).getAllByRole("columnheader");
    expect(columns.map((column) => column.textContent)).toEqual([
      "Event",
      "From",
      "To",
      "Time",
      "Detail",
      "Status",
      "State after",
    ]);
    for (const column of columns) {
      expect(column.getAttribute("scope")).toBe("col");
    }

    expect(
      within(table)
        .getByRole("rowheader", { name: "Create order" })
        .getAttribute("scope"),
    ).toBe("row");
  });

  it("lays the same recorded facts out under those headers", async () => {
    const user = userEvent.setup();
    renderTrace();
    await user.click(toggle());

    const created = screen.getByRole("row", { name: /^Create order,/ });
    // The whole path, the hop through PayPal Emulator, the status with its label and
    // round trip, and the state the call left behind.
    expect(
      within(created)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ).toEqual([
      "Your app",
      "PayPal, via PayPal Emulator",
      "0 ms",
      "POST /v2/checkout/orders",
      "201 CREATED 84 ms",
      "OrderCREATED",
    ]);

    // The waiting band is a fact between two rows visually, and it belongs to
    // the event that waited, so it reads in that event's own time cell.
    const delivered = screen.getByRole("row", { name: /^Webhook received,/ });
    expect(within(delivered).getAllByRole("cell")[2]?.textContent).toBe(
      "2.4 s, after waiting 2.3 s",
    );

    // A row that records an absence has no request and no status, and a table
    // cell cannot be silent about that the way an empty lane can.
    const missing = screen.getByRole("row", { name: /^Application handler,/ });
    const missingCells = within(missing).getAllByRole("cell");
    expect(missingCells[3]?.textContent).toBe("None recorded");
    expect(missingCells[4]?.textContent).toBe("None recorded");
    expect(missingCells[5]?.textContent).toBe("HandlerNot configured");
  });

  it("selects the same event the lane row selects", async () => {
    const user = userEvent.setup();
    const { onSelect } = renderTrace();
    await user.click(toggle());

    await user.click(screen.getByRole("row", { name: /^Webhook received,/ }));
    expect(onSelect).toHaveBeenCalledWith(1);
  });

  it("is reachable and operable with the keyboard alone", async () => {
    const user = userEvent.setup();
    const { onSelect } = renderTrace();

    // The disclosure is the first stop inside the panel, and Enter opens it:
    // a keyboard user never has to find the control with a pointer.
    await user.tab();
    expect(document.activeElement).toBe(toggle());
    await user.keyboard("{Enter}");

    // Then ONE stop into the table, arrows to move inside it and Enter to
    // select, which is the house roving cursor
    // (components/ui/roving-rows.tsx) rather than a second keyboard model.
    await user.tab();
    expect(document.activeElement).toBe(
      screen.getByRole("row", { name: /^Create order,/ }),
    );
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(document.activeElement).toBe(
      screen.getByRole("row", { name: /^Application handler,/ }),
    );
    expect(onSelect).toHaveBeenCalledWith(2);

    // And Shift+Tab leaves the table in one stop rather than walking back up
    // every row.
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(toggle());
  });

  it("says which row is selected in words, not only in colour", async () => {
    const user = userEvent.setup();
    renderTrace(1);
    await user.click(toggle());

    expect(
      screen.getByRole("row", { name: /^Webhook received,.*, selected$/ }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("row", { name: /^Create order,.*, selected$/ }),
    ).toBeNull();
  });

  it("announces one selected pill and calls the others nothing", () => {
    renderTrace(1);

    expect(
      screen
        .getByRole("button", { name: /^Webhook received,/ })
        .getAttribute("aria-current"),
    ).toBe("true");

    // The pills are one single-selection group. aria-pressed announced every
    // unselected row as an independent toggle that is "not pressed", so a
    // trace of three events said "not pressed" twice to say one thing.
    for (const name of [/^Create order,/, /^Application handler,/]) {
      const pill = screen.getByRole("button", { name });
      expect(pill.getAttribute("aria-current")).toBeNull();
      expect(pill.getAttribute("aria-pressed")).toBeNull();
    }

    expect(document.querySelectorAll("[aria-current]")).toHaveLength(1);
  });

  it("offers no table where there is nothing recorded to tabulate", () => {
    render(
      <JourneyTrace
        events={[]}
        selectedIndex={-1}
        selectedKinds={new Set<string>()}
        onSelect={() => {}}
        resources={RESOURCES}
        onSelectResource={() => {}}
        emptyLabel="Nothing recorded yet."
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Show the trace as a table" }),
    ).toBeNull();
    expect(screen.getByText("Nothing recorded yet.")).toBeTruthy();
  });
});
