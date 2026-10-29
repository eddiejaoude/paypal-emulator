import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  StatusGroup,
  statusTriggerLabel,
  useHeaderStatusAttention,
} from "@/components/layout/header/status-group";

/** A stand-in chip: reports `active` under `id`, like AppIndicator does. */
function Chip({ id, active }: { id: string; active: boolean }) {
  useHeaderStatusAttention(id, active);
  return <span>{id}</span>;
}

type ChipSpec = { id: string; active: boolean };

function renderGroup(chips: ChipSpec[]) {
  const tree = (list: ChipSpec[]) => (
    <StatusGroup>
      {list.map((chip, i) => (
        <Chip key={`${chip.id}-${i}`} id={chip.id} active={chip.active} />
      ))}
    </StatusGroup>
  );
  const view = render(tree(chips));
  return { update: (next: ChipSpec[]) => view.rerender(tree(next)) };
}

/**
 * The trigger by its exact accessible name, the way a screen reader or a
 * speech-input user meets it. Throws when no button has that name.
 */
const trigger = (name: string | RegExp = /^Status/) =>
  screen.getByRole("button", { name });

describe("statusTriggerLabel", () => {
  it.each([
    [0, "Status"],
    [1, "Status: 1 needs attention"],
    [2, "Status: 2 need attention"],
    // Boundary: a negative count is nothing to report, not "-1 need".
    [-1, "Status"],
  ])("names %i active chips as %j", (count, label) => {
    expect(statusTriggerLabel(count)).toBe(label);
  });
});

describe("StatusGroup attention", () => {
  it("names the trigger Status with nothing active", () => {
    renderGroup([
      { id: "forward-target", active: false },
      { id: "relay", active: false },
    ]);
    // No count on screen, so the visible text is the whole name.
    expect(trigger("Status").textContent).toBe("Status");
  });

  it("counts one and two active chips, in the visible text too", () => {
    const { update } = renderGroup([
      { id: "forward-target", active: true },
      { id: "relay", active: false },
    ]);
    expect(trigger("Status: 1 needs attention").textContent).toBe("Status 1");

    update([
      { id: "forward-target", active: true },
      { id: "relay", active: true },
    ]);
    expect(trigger("Status: 2 need attention").textContent).toBe("Status 2");
  });

  it("drops a chip from the count once it reports inactive", () => {
    const { update } = renderGroup([
      { id: "forward-target", active: true },
      { id: "relay", active: true },
    ]);
    update([
      { id: "forward-target", active: true },
      { id: "relay", active: false },
    ]);
    expect(trigger("Status: 1 needs attention")).toBeTruthy();
  });

  it("drops a chip from the count when it unmounts", () => {
    const { update } = renderGroup([
      { id: "forward-target", active: true },
      { id: "relay", active: true },
    ]);
    update([{ id: "relay", active: true }]);
    expect(trigger("Status: 1 needs attention")).toBeTruthy();
  });

  it("counts one key once, however many chips report it", () => {
    renderGroup([
      { id: "relay", active: true },
      { id: "relay", active: true },
    ]);
    expect(trigger("Status: 1 needs attention")).toBeTruthy();
  });

  it("does nothing outside a StatusGroup", () => {
    render(<Chip id="relay" active />);
    expect(screen.getByText("relay")).toBeTruthy();
  });
});

describe("StatusGroup disclosure", () => {
  it("opens a group named Status and closes it on Escape, focus on the trigger", () => {
    renderGroup([{ id: "relay", active: false }]);
    const panel = screen.getByRole("group", { name: "Status", hidden: true });
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(trigger().getAttribute("aria-controls")).toBe(panel.id);

    fireEvent.click(trigger());
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("group", { name: "Status" })).toBe(panel);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger());
  });

  it("leaves the first Escape to a chip whose own popover is open", () => {
    render(
      <StatusGroup>
        <button type="button" aria-expanded="true">
          Sample data
        </button>
      </StatusGroup>,
    );
    fireEvent.click(trigger());
    fireEvent.keyDown(window, { key: "Escape" });
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
  });

  it("closes when focus moves outside, but not when it drops to nowhere", () => {
    render(
      <>
        <StatusGroup>
          <button type="button">Sample data</button>
        </StatusGroup>
        <button type="button">Elsewhere</button>
      </>,
    );
    fireEvent.click(trigger());
    const chip = screen.getByRole("button", { name: "Sample data" });

    // A chip disabling itself mid-action blurs to no element at all.
    fireEvent.blur(chip, { relatedTarget: null });
    expect(trigger().getAttribute("aria-expanded")).toBe("true");

    fireEvent.blur(chip, {
      relatedTarget: screen.getByRole("button", { name: "Elsewhere" }),
    });
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });
});
