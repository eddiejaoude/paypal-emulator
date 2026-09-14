/**
 * `components/ui/json-view` — what a developer can actually do with a payload:
 * read it in colour, and give it the whole screen (#400).
 *
 * The colour classes ARE the contract here, which is why they are asserted
 * directly: highlighting has no other observable effect, and the failure mode
 * is a key and its value rendering the same. `lib/highlight` is unit-tested for
 * which token gets which type; this file covers the half that needs a DOM —
 * that the spans reach the page, that nothing of the body is lost on the way,
 * and the overlay's focus contract (focus in, Tab kept inside, Escape out,
 * focus handed back), which a screen-reader user meets first (#73 §2.7).
 */
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TOKEN_CLASS } from "@/lib/highlight";
import { ExpandJsonButton, JsonBlock } from "@/components/ui/json-view";

const BODY = JSON.stringify(
  { id: "ORD-1", status: "CREATED", amount: 42, live: false, note: null },
  null,
  2,
);

/** The colour the block painted `text` with, by the class on its span. */
function classOf(text: string): string | undefined {
  return [...document.querySelectorAll("pre span")].find(
    (span) => span.textContent === text,
  )?.className;
}

const expandButton = () =>
  screen.getByRole("button", { name: "Expand Response" });
const dialog = () => screen.getByRole("dialog", { name: "Response" });

describe("JsonBlock", () => {
  it("renders the body verbatim, in the dialect's colours", () => {
    const view = render(<JsonBlock text={BODY} />);

    // Nothing added, nothing dropped: a highlighter that mangled the body
    // would still look plausible on screen.
    expect(view.container.querySelector("pre")?.textContent).toBe(BODY);
    expect(classOf('"id"')).toBe(TOKEN_CLASS.key);
    expect(classOf('"ORD-1"')).toBe(TOKEN_CLASS.string);
    expect(classOf("42")).toBe(TOKEN_CLASS.number);
    expect(classOf("false")).toBe(TOKEN_CLASS.keyword);
    expect(classOf("null")).toBe(TOKEN_CLASS.keyword);
    // A key and its value are the same characters and must not be the same
    // colour, which is the one thing a reader is scanning for.
    expect(classOf('"status"')).not.toBe(classOf('"CREATED"'));
  });
  it("is reachable from the keyboard, because it scrolls", () => {
    // axe: scrollable-region-focusable. The panes that render this are
    // max-height boxes, and a scroll container outside the tab order cannot
    // be scrolled without a mouse.
    render(<JsonBlock text={BODY} role="group" aria-label="Event payload" />);

    expect(screen.getByRole("group", { name: "Event payload" }).tabIndex).toBe(
      0,
    );
  });

  it("leaves a body that is not JSON readable", () => {
    render(<JsonBlock text="502 Bad Gateway" role="group" />);

    expect(screen.getByRole("group").textContent).toBe("502 Bad Gateway");
  });
});

describe("ExpandJsonButton", () => {
  it("opens nothing until it is pressed", () => {
    render(<ExpandJsonButton text={BODY} title="Response" />);

    expect(screen.queryByRole("dialog")).toBeNull();
    // The name carries the body's title, so a page with two of these does not
    // offer two controls called "Expand".
    expect(expandButton().getAttribute("aria-haspopup")).toBe("dialog");
  });

  it("shows the whole body in a named modal dialog", async () => {
    const user = userEvent.setup();
    render(<ExpandJsonButton text={BODY} title="Response" />);

    await user.click(expandButton());

    expect(dialog().getAttribute("aria-modal")).toBe("true");
    expect(dialog().textContent).toContain(BODY);
    expect(
      dialog().querySelector(`span.${CSS.escape(TOKEN_CLASS.key)}`)
        ?.textContent,
    ).toBe('"id"');
  });

  it("closes on Escape, on the close button and on the backdrop", async () => {
    const user = userEvent.setup();
    const view = render(<ExpandJsonButton text={BODY} title="Response" />);

    await user.click(expandButton());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();

    await user.click(expandButton());
    await user.click(screen.getByRole("button", { name: "Close (Esc)" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    await user.click(expandButton());
    // The backdrop is aria-hidden and has no role, so it is addressed the way
    // a pointer reaches it. By tag, because the Expand glyph is aria-hidden
    // too and comes first in the tree.
    const backdrop = view.container.querySelector("div[aria-hidden]");
    fireEvent.click(backdrop!);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("takes focus on open and hands it back on close", async () => {
    const user = userEvent.setup();
    render(<ExpandJsonButton text={BODY} title="Response" />);

    await user.click(expandButton());
    const close = screen.getByRole("button", { name: "Close (Esc)" });
    expect(document.activeElement).toBe(close);

    await user.keyboard("{Escape}");

    // Not the page behind: the control the developer pressed.
    expect(document.activeElement).toBe(expandButton());
  });

  it("keeps Tab inside the overlay", async () => {
    const user = userEvent.setup();
    render(<ExpandJsonButton text={BODY} title="Response" />);
    await user.click(expandButton());

    // Two focusables: the close button and the body itself, which is in the
    // tab order because it scrolls. Tab off the last wraps to the first.
    const close = screen.getByRole("button", { name: "Close (Esc)" });
    await user.tab();
    expect(dialog().contains(document.activeElement)).toBe(true);
    await user.tab();
    expect(document.activeElement).toBe(close);
  });

  it("pins the page behind it and restores the previous overflow", async () => {
    // Not "" — restoring to empty would drop an overflow set by something
    // else, which is the case lockScroll exists to keep.
    document.body.style.overflow = "auto";
    const user = userEvent.setup();
    render(<ExpandJsonButton text={BODY} title="Response" />);

    await user.click(expandButton());
    expect(document.body.style.overflow).toBe("hidden");

    await user.keyboard("{Escape}");
    expect(document.body.style.overflow).toBe("auto");
  });
});
