/**
 * `components/ui/route-modal` — the focus contract of every intercepted-route
 * dialog (today the approval overlay).
 *
 * `lib/focus-trap` is unit-tested as pure functions; what those tests cannot
 * see is the browser half: does focus actually move into the dialog, does Tab
 * off the last control wrap to the first — a link or a `<select>` included,
 * the two the hand-rolled copies had dropped (#172) — does the page behind
 * stop scrolling, does Escape close, does focus return to whatever the
 * developer was on before it opened. A screen-reader user notices every one
 * of them immediately (#73 §2.7).
 *
 * `next/navigation` is mocked because it is the seam under test: closing IS
 * `router.back()`, and unmounting IS `router.refresh()` — asserting the calls
 * is asserting the contract. The component itself is never mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { startTransition } from "react";
import { createRoot } from "react-dom/client";
import { RouteModal } from "@/components/ui/route-modal";

const router = vi.hoisted(() => ({
  back: vi.fn(),
  refresh: vi.fn(),
  push: vi.fn(),
}));
/** What useRouter() returns; a case swaps it for a new router identity. */
const routing = vi.hoisted(() => ({ router }));
vi.mock("next/navigation", () => ({ useRouter: () => routing.router }));

/** A panel with two of its own controls, so Tab has somewhere to wrap. */
function Panel() {
  return (
    <RouteModal label="Approve payment">
      <div>
        <button type="button">Approve</button>
        <button type="button">Cancel</button>
      </div>
    </RouteModal>
  );
}

/**
 * A panel whose cycle ends on the two controls the drifted copies missed: a
 * link, and a `<select>` last so the wrap has to recognise it.
 */
function PanelWithLinkAndSelect() {
  return (
    <RouteModal label="Approve payment">
      <div>
        <a href="/dashboard">Docs</a>
        <select aria-label="Reason">
          <option>Duplicate</option>
        </select>
      </div>
    </RouteModal>
  );
}

/**
 * A panel whose last element is `last`, with a control on the page behind
 * the dialog to escape to. A natively disabled control can never be the
 * active element, so a cycle that counted one as its end never saw Tab
 * leave the real last control, and focus walked out of the dialog (#806).
 * `last` is a control for the #806 cases and a `tabIndex={-1}` heading for
 * the #865 ones; either way the Page behind button is what Tab escapes to
 * when the trap is wrong.
 */
function PanelEndingWith({ last }: { last: React.ReactNode }) {
  return (
    <>
      <RouteModal label="Approve payment">
        <div>
          <button type="button">Approve</button>
          {last}
        </div>
      </RouteModal>
      <button type="button">Page behind</button>
    </>
  );
}

const closeButton = () => screen.getByRole("button", { name: "Close" });

beforeEach(() => {
  routing.router = router;
  router.back.mockClear();
  router.refresh.mockClear();
});

describe("RouteModal", () => {
  it("is a named modal dialog", () => {
    render(<Panel />);

    const dialog = screen.getByRole("dialog", { name: "Approve payment" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
  });

  it("moves focus to the close button on open", () => {
    render(<Panel />);

    expect(document.activeElement).toBe(closeButton());
  });

  it("wraps Tab off the last control back to the first", async () => {
    const user = userEvent.setup();
    render(<Panel />);
    const cancel = screen.getByRole("button", { name: "Cancel" });
    cancel.focus();

    await user.tab();

    // Without the trap, focus would leave the dialog for the page behind it.
    expect(document.activeElement).toBe(closeButton());
  });

  it("wraps Shift+Tab off the first control to the last", async () => {
    const user = userEvent.setup();
    render(<Panel />);
    expect(document.activeElement).toBe(closeButton());

    await user.tab({ shift: true });

    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Cancel" }),
    );
  });

  it("leaves Tab alone in the middle of the cycle", async () => {
    const user = userEvent.setup();
    render(<Panel />);
    screen.getByRole("button", { name: "Approve" }).focus();

    await user.tab();

    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Cancel" }),
    );
  });

  it("closes on Escape, on the close button and on the backdrop", async () => {
    const user = userEvent.setup();
    const view = render(<Panel />);

    await user.keyboard("{Escape}");
    expect(router.back).toHaveBeenCalledOnce();

    await user.click(closeButton());
    expect(router.back).toHaveBeenCalledTimes(2);

    // The backdrop is aria-hidden and has no role, so it is addressed the way
    // a pointer reaches it.
    const backdrop = view.container.querySelector("[aria-hidden]");
    fireEvent.click(backdrop!);
    expect(router.back).toHaveBeenCalledTimes(3);
  });

  it("restores focus to the element that was focused before it opened, and refreshes the page it covered", () => {
    const opener = document.createElement("button");
    opener.textContent = "Approve";
    document.body.append(opener);
    opener.focus();

    const view = render(<Panel />);
    expect(document.activeElement).toBe(closeButton());

    view.unmount();

    expect(document.activeElement).toBe(opener);
    // Whatever the modal mutated shows up in the page beneath it.
    expect(router.refresh).toHaveBeenCalledOnce();
    opener.remove();
  });

  it("counts a link and a select as part of the cycle", async () => {
    const user = userEvent.setup();
    render(<PanelWithLinkAndSelect />);
    const reason = screen.getByRole("combobox", { name: "Reason" });
    reason.focus();

    // The select is the last focusable, so Tab off it must wrap — a selector
    // that omits `select` would treat the link as the end and let Tab out.
    await user.tab();
    expect(document.activeElement).toBe(closeButton());

    // And Shift+Tab off the first comes back to it, not to the link.
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(reason);
  });

  it.each<{ kind: string; last: React.ReactNode }>([
    {
      kind: "a disabled button",
      last: (
        <button type="button" disabled>
          Retry
        </button>
      ),
    },
    { kind: "a disabled input", last: <input aria-label="Amount" disabled /> },
    {
      kind: "a disabled select",
      last: (
        <select aria-label="Reason" disabled>
          <option>Duplicate</option>
        </select>
      ),
    },
    {
      kind: "a disabled textarea",
      last: <textarea aria-label="Note" disabled />,
    },
    {
      kind: "a disabled button placed in the tab order",
      last: (
        <button type="button" disabled tabIndex={0}>
          Retry
        </button>
      ),
    },
    {
      kind: "a hidden input",
      last: <input type="hidden" name="id" value="sbx-1" />,
    },
    {
      kind: "a button in a disabled fieldset",
      last: (
        <fieldset disabled>
          <button type="button">Retry</button>
        </fieldset>
      ),
    },
  ])(
    "wraps Tab off the last enabled control when the panel ends on $kind (#806)",
    async ({ last }) => {
      const user = userEvent.setup();
      render(<PanelEndingWith last={last} />);
      screen.getByRole("button", { name: "Approve" }).focus();

      await user.tab();

      expect(document.activeElement).toBe(closeButton());
    },
  );

  it("wraps Shift+Tab off the first control past a disabled last one (#806)", async () => {
    const user = userEvent.setup();
    render(
      <PanelEndingWith
        last={
          <button type="button" disabled>
            Retry
          </button>
        }
      />,
    );
    expect(document.activeElement).toBe(closeButton());

    // A disabled control refuses `.focus()`, so a cycle ending on one left
    // Shift+Tab stuck on the close button instead of reaching Approve.
    await user.tab({ shift: true });

    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Approve" }),
    );
  });

  it("counts an enabled textarea as the end of the cycle", async () => {
    const user = userEvent.setup();
    render(<PanelEndingWith last={<textarea aria-label="Note" />} />);
    screen.getByRole("textbox", { name: "Note" }).focus();

    await user.tab();

    expect(document.activeElement).toBe(closeButton());
  });

  // The approval card's result: its heading takes focus so a screen reader
  // reads it (#865), but `tabIndex={-1}` keeps it out of the cycle. Focus
  // resting there used to be "outside the dialog" to the trap, so Tab went
  // on to the page behind.
  const resultHeading = <h3 tabIndex={-1}>Order approved</h3>;
  const focusResultHeading = () =>
    screen.getByRole("heading", { name: "Order approved" }).focus();

  it("wraps Tab off a focused result heading that ends the panel", async () => {
    const user = userEvent.setup();
    render(<PanelEndingWith last={resultHeading} />);
    focusResultHeading();

    await user.tab();

    expect(document.activeElement).toBe(closeButton());
  });

  it("leaves Shift+Tab off a focused result heading to the control before it", async () => {
    const user = userEvent.setup();
    render(<PanelEndingWith last={resultHeading} />);
    focusResultHeading();

    await user.tab({ shift: true });

    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Approve" }),
    );
  });

  it("pins the page behind it and restores the previous overflow on close", () => {
    // Not "" — restoring to empty would drop an overflow set by something
    // else, which is the case lockScroll exists to keep.
    document.body.style.overflow = "auto";

    const view = render(<Panel />);
    expect(document.body.style.overflow).toBe("hidden");

    view.unmount();
    expect(document.body.style.overflow).toBe("auto");
  });
});

describe("the commits that open and close it (#1404)", () => {
  it("has focus on Close and closes on an Escape pressed in the commit that first shows it", async () => {
    // The approval overlay is an intercepted route, so a navigation mounts
    // it, and the App Router commits a navigation inside startTransition.
    // React yields to the browser, which may paint, before it runs a
    // transition's passive effects, so the overlay can be on screen before
    // any useEffect of its own has run, and a key pressed then has to find
    // the Escape listener already installed.
    // Rendered outside act on purpose: act flushes passive effects before it
    // returns, which would close the very gap this test presses into.
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    // A MutationObserver callback is a microtask, so it runs once the commit
    // that inserted the dialog has finished and before the scheduler task
    // that flushes the transition's passive effects.
    const arrival = Promise.withResolvers<{
      dialog: string | null;
      focused: string | null | undefined;
      closes: number;
    }>();
    const observer = new MutationObserver(() => {
      const dialog = container.querySelector('[role="dialog"]');
      if (!dialog) return;
      observer.disconnect();
      // Where focus is in the frame the overlay first shows.
      const focused = document.activeElement?.getAttribute("aria-label");
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      arrival.resolve({
        dialog: dialog.getAttribute("aria-label"),
        focused,
        closes: router.back.mock.calls.length,
      });
    });
    observer.observe(container, { childList: true });
    // Without a bound, a dialog that never arrives would fail as a vitest
    // timeout that names nothing.
    const neverInserted = Promise.withResolvers<never>();
    const giveUp = setTimeout(
      () => neverInserted.reject(new Error("the dialog was never inserted")),
      1000,
    );
    try {
      startTransition(() => root.render(<Panel />));
      expect(
        await Promise.race([arrival.promise, neverInserted.promise]),
      ).toEqual({ dialog: "Approve payment", focused: "Close", closes: 1 });
    } finally {
      clearTimeout(giveUp);
      observer.disconnect();
      act(() => root.unmount());
      container.remove();
    }
  });

  /** The page the overlay opens over, with the button that opens it. */
  function Page({ open }: { open: boolean }) {
    return (
      <main tabIndex={-1}>
        <button type="button">Open the approval</button>
        {open && <Panel />}
      </main>
    );
  }

  it("hands focus back to the opener after a close that began with focus outside the dialog", () => {
    // A click on the backdrop moves focus to the page's <main> before the
    // overlay closes, and React ends the closing commit by focusing again
    // whatever held focus when that commit began. A focus() made from inside
    // the commit, by a layout effect's cleanup, loses to it: the opener gets
    // focus and <main> takes it straight back.
    const { rerender } = render(<Page open={false} />);
    const opener = screen.getByRole("button", { name: "Open the approval" });
    opener.focus();
    rerender(<Page open />);
    expect(document.activeElement).toBe(closeButton());

    screen.getByRole("main").focus();
    rerender(<Page open={false} />);

    expect(document.activeElement).toBe(opener);
  });

  it("leaves focus where the reader is and closes through the new router when useRouter returns a new object", () => {
    // The listener's effect re-runs on a new router identity. Focusing Close
    // lives in its own mount-only effect so that re-run cannot pull focus
    // off the control the reader is on.
    const { rerender } = render(<Page open={false} />);
    const opener = screen.getByRole("button", { name: "Open the approval" });
    opener.focus();
    rerender(<Page open />);
    const approve = screen.getByRole("button", { name: "Approve" });
    approve.focus();

    const next = { back: vi.fn(), refresh: vi.fn(), push: vi.fn() };
    routing.router = next;
    rerender(<Page open />);

    expect(document.activeElement).toBe(approve);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(next.back).toHaveBeenCalledTimes(1);
    expect(router.back).not.toHaveBeenCalled();

    rerender(<Page open={false} />);
    expect(document.activeElement).toBe(opener);
  });
});
