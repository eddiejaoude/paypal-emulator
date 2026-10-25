/**
 * `components/ui/tab-keys` — the keyboard layer all three of PayPal Emulator's
 * tablists wear (#274, #288).
 *
 * One implementation serves a tab that is a `<button>` (connect-wizard's two
 * groups) and a tab that is an `<a href>` (the Settings tabs), and its own
 * history is two bugs that came from the difference: Space scrolled the
 * anchor tablist by 308px while selecting on the button ones, and a tablist
 * with no tabs reached `.focus()` on `undefined` through a NaN modulo. Both
 * are boundary cases of a module that had no test of its own — the file was
 * at 0% unit coverage, exercised only through whichever tablist an e2e spec
 * happened to drive.
 *
 * Selection follows focus here, which is what makes the contract observable
 * without a router: moving means `focus()` AND `click()` on the neighbour, so
 * each tablist keeps its own single `onClick` (or its own `href`) as the one
 * place selection changes. The harness below is the two real shapes and
 * nothing else — a plain `<button role="tab">` group, and an `<a href="#…">`
 * group, whose click jsdom implements.
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { onTabKeyDown } from "@/components/ui/tab-keys";

/** The labels every tablist in this file is built from. */
const LABELS = ["Sandbox", "Testing", "Emulator", "Maintenance"] as const;

/**
 * A tablist of the shape under test. `as` picks the element the tabs are, and
 * `selected` is the roving-focus anchor: the tab that carries
 * `aria-selected="true"` and `tabIndex=0`, exactly as the real ones do.
 */
function Tablist({
  as = "button",
  labels = [...LABELS] as string[],
  selected = 0,
  onSelect,
  extra,
}: {
  as?: "button" | "anchor";
  labels?: string[];
  selected?: number;
  onSelect?: (label: string) => void;
  /** A control that is not a tab, inside the tablist. */
  extra?: React.ReactNode;
}) {
  return (
    <div role="tablist" aria-label="Settings sections" onKeyDown={onTabKeyDown}>
      {labels.map((label, index) =>
        as === "button" ? (
          <button
            key={label}
            type="button"
            role="tab"
            aria-selected={index === selected}
            tabIndex={index === selected ? 0 : -1}
            onClick={() => onSelect?.(label)}
          >
            {label}
          </button>
        ) : (
          <a
            key={label}
            href={`#${label.toLowerCase()}`}
            role="tab"
            aria-selected={index === selected}
            tabIndex={index === selected ? 0 : -1}
            onClick={() => onSelect?.(label)}
          >
            {label}
          </a>
        ),
      )}
      {extra}
    </div>
  );
}

/** The tab a reader of the DOM would call focused. */
function focusedLabel(): string | null {
  return document.activeElement?.textContent ?? null;
}

function tab(label: string): HTMLElement {
  return screen.getByRole("tab", { name: label });
}

describe("arrow keys move between the tabs of the tablist the key came from", () => {
  it("focuses and activates the next tab on ArrowRight", () => {
    const onSelect = vi.fn();
    render(<Tablist selected={0} onSelect={onSelect} />);
    tab("Sandbox").focus();

    const notPrevented = fireEvent.keyDown(tab("Sandbox"), {
      key: "ArrowRight",
    });

    // Both halves, because either one alone is a broken tablist: focus
    // without the click moves the ring off the selected tab, and the click
    // without focus leaves the ring behind on a tab that is no longer
    // selected.
    expect(focusedLabel()).toBe("Testing");
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("Testing");
    // The arrow keys are the tablist's, so the page must not also scroll.
    expect(notPrevented).toBe(false);
  });

  it("focuses and activates the previous tab on ArrowLeft", () => {
    const onSelect = vi.fn();
    render(<Tablist selected={2} onSelect={onSelect} />);
    tab("Emulator").focus();

    fireEvent.keyDown(tab("Emulator"), { key: "ArrowLeft" });

    expect(focusedLabel()).toBe("Testing");
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("Testing");
  });

  it("wraps past the last tab, and past the first", () => {
    const onSelect = vi.fn();
    render(<Tablist selected={3} onSelect={onSelect} />);
    tab("Maintenance").focus();

    fireEvent.keyDown(tab("Maintenance"), { key: "ArrowRight" });
    expect(focusedLabel()).toBe("Sandbox");

    fireEvent.keyDown(tab("Sandbox"), { key: "ArrowLeft" });
    expect(focusedLabel()).toBe("Maintenance");

    expect(onSelect.mock.calls).toEqual([["Sandbox"], ["Maintenance"]]);
  });

  it("moves from the tab the key came from, not from the selected one", () => {
    // Roving focus keeps these the same during normal use. They come apart
    // when focus was moved some other way — a click on a tab that navigates,
    // or programmatic focus — and anchoring on `aria-selected` there moves
    // the wrong way, which is a tab jumping backwards under the reader's
    // hand.
    const onSelect = vi.fn();
    render(<Tablist selected={0} onSelect={onSelect} />);
    tab("Emulator").focus();

    fireEvent.keyDown(tab("Emulator"), { key: "ArrowRight" });

    expect(focusedLabel()).toBe("Maintenance");
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("Maintenance");
  });

  it("falls back to the selected tab when the key came from the tablist itself", () => {
    // The container is focusable in exactly one way that matters: a keypress
    // that reaches the handler with `e.target` set to something that is not
    // one of the tabs (the tablist's own padding, a wrapper). `indexOf` is -1
    // there, and the selected tab is the only sensible anchor left.
    const onSelect = vi.fn();
    render(<Tablist selected={1} onSelect={onSelect} />);

    fireEvent.keyDown(screen.getByRole("tablist"), { key: "ArrowRight" });

    expect(focusedLabel()).toBe("Emulator");
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("Emulator");
  });
});

describe("Home and End jump to the ends", () => {
  it("End focuses the last tab and Home the first", () => {
    const onSelect = vi.fn();
    render(<Tablist selected={1} onSelect={onSelect} />);
    tab("Testing").focus();

    const endNotPrevented = fireEvent.keyDown(tab("Testing"), { key: "End" });
    expect(focusedLabel()).toBe("Maintenance");
    expect(endNotPrevented).toBe(false);

    fireEvent.keyDown(tab("Maintenance"), { key: "Home" });
    expect(focusedLabel()).toBe("Sandbox");

    expect(onSelect.mock.calls).toEqual([["Maintenance"], ["Sandbox"]]);
  });

  it("stays put when the tablist holds a single tab", () => {
    // One tab is the degenerate tablist the Settings page had while its
    // second section was being written: every key resolves to the tab that
    // is already focused, and it must still be one activation rather than
    // none.
    const onSelect = vi.fn();
    render(<Tablist labels={["Sandbox"]} onSelect={onSelect} />);
    tab("Sandbox").focus();

    fireEvent.keyDown(tab("Sandbox"), { key: "End" });

    expect(focusedLabel()).toBe("Sandbox");
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("Sandbox");
  });
});

describe("Space activates the focused tab", () => {
  it("activates an anchor tab and prevents its scroll", () => {
    // The bug this branch exists for: on `<a href>` tabs Space is scroll, so
    // the same keypress selected a tab on two tablists and scrolled the
    // panel on the third. preventDefault has to happen BEFORE the click.
    const onSelect = vi.fn();
    render(<Tablist as="anchor" selected={0} onSelect={onSelect} />);
    tab("Testing").focus();

    const notPrevented = fireEvent.keyDown(tab("Testing"), { key: " " });

    expect(notPrevented).toBe(false);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("Testing");
    // Space activates where it is; it never moves the ring.
    expect(focusedLabel()).toBe("Testing");
  });

  it("leaves Space alone when it came from a control that is not a tab", () => {
    // A checkbox or a text input inside the tablist bubbles through this
    // handler, and Space belongs to it. Swallowing it here would make a
    // checkbox untickable by keyboard, and would activate a tab instead.
    const onSelect = vi.fn();
    const onCheck = vi.fn();
    render(
      <Tablist
        selected={0}
        onSelect={onSelect}
        extra={
          <input
            type="checkbox"
            aria-label="Include archived"
            onClick={onCheck}
          />
        }
      />,
    );
    const checkbox = screen.getByRole("checkbox", { name: "Include archived" });

    const notPrevented = fireEvent.keyDown(checkbox, { key: " " });

    expect(notPrevented).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
    expect(onCheck).not.toHaveBeenCalled();
  });
});

describe("the keys the tablist does not own", () => {
  it("ignores the vertical arrows, because every tablist here is horizontal", () => {
    const onSelect = vi.fn();
    render(<Tablist selected={0} onSelect={onSelect} />);
    tab("Sandbox").focus();

    for (const key of ["ArrowDown", "ArrowUp", "Enter", "a", "Escape"]) {
      // Not prevented is the assertion: Enter is the button's own
      // activation and Escape belongs to whatever dialog is open.
      expect(fireEvent.keyDown(tab("Sandbox"), { key }), key).toBe(true);
    }

    expect(focusedLabel()).toBe("Sandbox");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("survives a tablist with no tabs at all", () => {
    // The NaN modulo: `(from + delta + 0) % 0` indexed nothing and `.focus()`
    // was called on undefined, which is a TypeError inside a keydown handler
    // — so an empty tablist took the page's error boundary with it.
    render(
      <div role="tablist" aria-label="Empty" onKeyDown={onTabKeyDown}>
        <span>nothing yet</span>
      </div>,
    );
    const tablist = screen.getByRole("tablist");

    for (const key of ["ArrowRight", "ArrowLeft", "Home", "End"]) {
      expect(() => fireEvent.keyDown(tablist, { key })).not.toThrow();
    }

    expect(screen.queryAllByRole("tab")).toHaveLength(0);
  });
});
