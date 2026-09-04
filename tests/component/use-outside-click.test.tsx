/**
 * `lib/use-outside-click` — three header popovers close through this hook
 * (sync indicator, tunnel toggle, MCP toggle) and no test ever clicked
 * outside any of them (#73 §2.2, §2.7).
 *
 * The hook is a `useEffect` over a document listener, so it is only testable
 * with a DOM: hence the component project. What it must get right is the
 * boundary (a click on a child of the popover is INSIDE it), the listener's
 * lifetime (one subscription, removed on unmount), and reading the latest
 * callback rather than the one captured when the listener was attached.
 */
import { describe, expect, it, vi } from "vitest";
import { useRef, useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { useOutsideClick } from "@/lib/use-outside-click";

/** A popover with a child, plus an unrelated element outside it. */
function Popover({ onOutside }: { onOutside: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useOutsideClick(ref, onOutside);
  return (
    <>
      <div ref={ref} data-testid="popover">
        <button type="button">inside</button>
      </div>
      <button type="button">outside</button>
    </>
  );
}

describe("useOutsideClick", () => {
  it("calls back on a mousedown outside the element", () => {
    const onOutside = vi.fn();
    render(<Popover onOutside={onOutside} />);

    fireEvent.mouseDown(screen.getByRole("button", { name: "outside" }));

    expect(onOutside).toHaveBeenCalledOnce();
  });

  it("stays silent for a mousedown on the element itself", () => {
    const onOutside = vi.fn();
    render(<Popover onOutside={onOutside} />);

    fireEvent.mouseDown(screen.getByTestId("popover"));

    expect(onOutside).not.toHaveBeenCalled();
  });

  it("treats a click on a descendant as inside — the popover's own controls", () => {
    const onOutside = vi.fn();
    render(<Popover onOutside={onOutside} />);

    fireEvent.mouseDown(screen.getByRole("button", { name: "inside" }));

    expect(onOutside).not.toHaveBeenCalled();
  });

  it("ignores clicks that are not mousedown — the popover closes on press, not on release", () => {
    const onOutside = vi.fn();
    render(<Popover onOutside={onOutside} />);

    fireEvent.mouseUp(screen.getByRole("button", { name: "outside" }));
    fireEvent.click(screen.getByRole("button", { name: "outside" }));

    expect(onOutside).not.toHaveBeenCalled();
  });

  it("stops listening once the element is gone", () => {
    const onOutside = vi.fn();
    // Outside the render container, so it survives the unmount and there is
    // still something to click after the popover has left the page.
    const elsewhere = document.createElement("button");
    document.body.append(elsewhere);
    const view = render(<Popover onOutside={onOutside} />);

    view.unmount();
    fireEvent.mouseDown(elsewhere);

    expect(onOutside).not.toHaveBeenCalled();
    elsewhere.remove();
  });

  it("calls the latest callback, without re-subscribing on every render", () => {
    // The consumers all pass a fresh inline arrow. The callback is held in a
    // ref so that costs one listener for the element's lifetime — and so the
    // click runs the CURRENT closure, not the first render's.
    const calls: number[] = [];
    const addSpy = vi.spyOn(document, "addEventListener");

    function Counting() {
      const [count, setCount] = useState(0);
      const ref = useRef<HTMLDivElement>(null);
      useOutsideClick(ref, () => calls.push(count));
      return (
        <>
          <div ref={ref}>popover</div>
          <button type="button" onClick={() => setCount(count + 1)}>
            bump
          </button>
          <button type="button">outside</button>
        </>
      );
    }
    render(<Counting />);
    const mousedownSubscriptions = () =>
      addSpy.mock.calls.filter(([type]) => type === "mousedown").length;
    const initial = mousedownSubscriptions();

    fireEvent.click(screen.getByRole("button", { name: "bump" }));
    fireEvent.click(screen.getByRole("button", { name: "bump" }));
    fireEvent.mouseDown(screen.getByRole("button", { name: "outside" }));

    expect(calls).toEqual([2]);
    expect(mousedownSubscriptions()).toBe(initial);
    addSpy.mockRestore();
  });
});
