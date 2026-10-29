/**
 * `trapTabTarget` from `lib/focus-trap`: the DOM entry point every dialog's
 * keydown handler calls. tests/unit/focus-trap.test.ts pins the cycle's
 * rules as pure functions; this pins what only a document can answer, which
 * is where an element that is inside the panel but outside the cycle sits
 * relative to the cycle's ends. A result heading focused with
 * `tabIndex={-1}` (#865) is that element, and Tab from it used to leave the
 * dialog.
 *
 * Called directly rather than through a dialog so both ends can be put
 * around the heading: every real dialog opens with a control in its cycle
 * (a Close button, or the command palette's search input), so a heading
 * before the first control only exists here.
 */
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { trapTabTarget } from "@/lib/focus-trap";

function Dialog({ headingFirst }: { headingFirst: boolean }) {
  const heading = <h2 tabIndex={-1}>Order approved</h2>;
  return (
    <>
      <div role="dialog" aria-label="Approve payment">
        {headingFirst && heading}
        <button type="button">Close</button>
        <button type="button">Approve</button>
        {!headingFirst && heading}
      </div>
      <button type="button">Page behind</button>
    </>
  );
}

const panel = () => screen.getByRole("dialog", { name: "Approve payment" });
const heading = () => screen.getByRole("heading", { name: "Order approved" });
const button = (name: string) => screen.getByRole("button", { name });

describe("trapTabTarget", () => {
  it("wraps Tab off the cycle's last control to its first", () => {
    render(<Dialog headingFirst={false} />);

    expect(trapTabTarget(panel(), button("Approve"), false)).toBe(
      button("Close"),
    );
  });

  it("wraps Tab off a focused heading that nothing focusable follows", () => {
    render(<Dialog headingFirst={false} />);

    expect(trapTabTarget(panel(), heading(), false)).toBe(button("Close"));
  });

  it("wraps Shift+Tab off a focused heading that nothing focusable precedes", () => {
    render(<Dialog headingFirst />);

    expect(trapTabTarget(panel(), heading(), true)).toBe(button("Approve"));
  });

  it("leaves Tab off a focused heading to the browser when a control follows it", () => {
    render(<Dialog headingFirst />);

    expect(trapTabTarget(panel(), heading(), false)).toBeNull();
  });

  it("leaves Shift+Tab off a focused heading to the browser when a control precedes it", () => {
    render(<Dialog headingFirst={false} />);

    expect(trapTabTarget(panel(), heading(), true)).toBeNull();
  });

  it("leaves focus outside the panel alone", () => {
    render(<Dialog headingFirst={false} />);

    expect(trapTabTarget(panel(), button("Page behind"), false)).toBeNull();
    expect(trapTabTarget(panel(), null, true)).toBeNull();
  });

  it("has nowhere to send focus in a panel with no focusable", () => {
    render(
      <div role="dialog" aria-label="Approve payment">
        <h2 tabIndex={-1}>Order approved</h2>
      </div>,
    );

    expect(trapTabTarget(panel(), heading(), false)).toBeNull();
    expect(trapTabTarget(panel(), heading(), true)).toBeNull();
  });
});
