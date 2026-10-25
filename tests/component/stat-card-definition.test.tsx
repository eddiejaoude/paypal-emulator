/**
 * `components/ui/stat-card` — how a figure's definition is reached (#329,
 * #331).
 *
 * Every card on the Overview states a number whose meaning is not obvious
 * from its label: "Completed Payments" counts settled ledger rows and
 * deliberately excludes the payments PayPal Emulator has only OBSERVED, which is the
 * whole reason the provenance chip exists. That explanation used to be a
 * `title` attribute — no keyboard route to it, and no reliable announcement —
 * so it is now a button with a described panel.
 *
 * Three claims a screenshot cannot check, and each is a way the affordance
 * has already been got wrong:
 *
 *   • The definition is announced WITH the figure and no card falls back to a
 *     `title` tooltip.
 *   • Escape closes the panel and gives focus back to the trigger, but only
 *     while the reader is still on the card. The panel is non-modal, so it
 *     closes as focus tabs past it, and an Escape pressed three cards later
 *     is not answered by a jump back to this one.
 *   • Nothing interactive sits inside the card's link. A button inside an
 *     anchor is invalid HTML and unreachable for some assistive tech, which
 *     is why the link is an overlay rather than a wrapper.
 *
 * The component is real: there is no seam here to mock, and the accessible
 * names are the assertion.
 */
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StatCard } from "@/components/ui/stat-card";

const LABEL = "Completed Payments";
const DEFINITION =
  "Payments with status COMPLETED in the synced window. Observed payments " +
  "are listed on the Payments page but not counted here.";

function renderCard(over: { href?: string } = {}) {
  return render(
    <StatCard
      label={LABEL}
      value="9"
      sub="Status COMPLETED right now"
      definition={DEFINITION}
      href={over.href}
    />,
  );
}

/** The button the definition is behind, addressed the way a reader hears it. */
function trigger(): HTMLButtonElement {
  return screen.getByRole("button", {
    name: `What ${LABEL} counts`,
  }) as HTMLButtonElement;
}

describe("StatCard, reaching a figure's definition", () => {
  it("describes the figure without a title tooltip", () => {
    const { container } = renderCard({ href: "/dashboard/payments" });

    // The definition is tied to the control, so it is announced rather than
    // hovered for.
    const describedBy = trigger().getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const panel = container.querySelector(`#${CSS.escape(describedBy ?? "")}`);
    expect(panel?.textContent).toBe(DEFINITION);

    // …and nothing on the card is a `title`. That attribute is what this
    // replaced: it never reaches a keyboard, and touch never sees it at all.
    expect(container.querySelectorAll("[title]")).toHaveLength(0);
  });

  it("opens from the keyboard, and Escape closes it with focus still on the trigger", async () => {
    const user = userEvent.setup();
    renderCard({ href: "/dashboard/payments" });

    // Keyboard only: no click anywhere in this test.
    const button = trigger();
    for (let i = 0; i < 10 && document.activeElement !== button; i += 1) {
      await user.tab();
    }
    expect(document.activeElement).toBe(button);

    await user.keyboard("{Enter}");
    expect(button.getAttribute("aria-expanded")).toBe("true");

    // The reader is still on the card, so this Escape is theirs: the panel
    // closes and the control that opened it keeps the focus. A close that
    // reset focus, or blurred what it removed, would drop a keyboard reader
    // on the body at the top of a four-card grid.
    await user.keyboard("{Escape}");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(button);
  });

  it("closes as focus tabs past the card, and Escape out there moves nothing", async () => {
    const user = userEvent.setup();
    // A control after the card, so focus has somewhere real to go: this is
    // the reader who opened a definition, carried on down the grid, and then
    // pressed Escape for a reason of their own.
    render(
      <>
        <StatCard
          label={LABEL}
          value="9"
          definition={DEFINITION}
          href="/dashboard/payments"
        />
        <button type="button">Next card</button>
      </>,
    );

    const button = trigger();
    const next = screen.getByRole("button", { name: "Next card" });
    for (let i = 0; i < 10 && document.activeElement !== button; i += 1) {
      await user.tab();
    }
    await user.keyboard("{Enter}");
    expect(button.getAttribute("aria-expanded")).toBe("true");

    // Focus leaving takes the panel with it: a popover nobody is inside is
    // not left open behind the reader, and it is not left listening either.
    await user.tab();
    expect(document.activeElement).toBe(next);
    expect(button.getAttribute("aria-expanded")).toBe("false");

    // Return-to-trigger is a modal's promise. This is a popover, so Escape
    // from the next card is not a summons back to this one.
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(next);
  });

  it("stays open for a reader inside its text, and Escape there takes no focus", async () => {
    const user = userEvent.setup();
    renderCard();
    const button = trigger();

    await user.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");

    // Reading, or selecting, the definition itself. The press lands inside
    // the card on nothing focusable, so focus goes nowhere at all: closing
    // on that would shut the panel under the reader mid-sentence, and it is
    // why "focus left" is a named destination and not merely a blur.
    await user.click(screen.getByText(DEFINITION));
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).not.toBe(button);

    // Escape still dismisses it from out here, and still leaves focus where
    // the reader put it: the trigger is not owed it back.
    await user.keyboard("{Escape}");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).not.toBe(button);
  });

  it("keeps the card's link free of nested controls", () => {
    const { container } = renderCard({ href: "/dashboard/payments" });

    // The whole card is the link's target, and the link is named by the
    // figure it leads to.
    expect(screen.getByRole("link", { name: LABEL }).getAttribute("href")).toBe(
      "/dashboard/payments",
    );
    // A button (or a second link) inside that anchor is invalid HTML, and the
    // definition is exactly the control that would end up there.
    expect(container.querySelectorAll("a button, a a")).toHaveLength(0);
  });

  it("offers the definition on a card with no link at all", async () => {
    const user = userEvent.setup();
    renderCard();

    // Gross Revenue has no destination, so the definition is the card's only
    // control: it must not depend on the link being there.
    expect(screen.queryByRole("link")).toBeNull();
    await user.click(trigger());
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
  });
});
