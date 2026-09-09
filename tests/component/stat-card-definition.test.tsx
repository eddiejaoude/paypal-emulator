/**
 * `components/ui/stat-card` — how a figure's definition is reached (#329,
 * #331).
 *
 * Every card on the Overview states a number whose meaning is not obvious
 * from its label: "Completed Payments" counts settled ledger rows and
 * deliberately excludes the payments Studio has only OBSERVED, which is the
 * whole reason the provenance chip exists. That explanation used to be a
 * `title` attribute — no keyboard route to it, and no reliable announcement —
 * so it is now a button with a described panel.
 *
 * Three claims a screenshot cannot check, and each is a way the affordance
 * has already been got wrong:
 *
 *   • The definition is announced WITH the figure and no card falls back to a
 *     `title` tooltip.
 *   • Escape closes the panel and gives focus back to the trigger. A panel
 *     that closes while dropping focus to the body loses the reader's place
 *     on a four-card grid.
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

  it("opens from the keyboard, and Escape closes it and takes focus back", async () => {
    const user = userEvent.setup();
    // A control after the card, so focus has somewhere real to be when
    // Escape arrives. Without one the trigger still holds focus and the
    // hand-back is unobservable — which is how a card that closed its panel
    // and abandoned the reader wherever they were would pass.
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

    // Keyboard only: no click anywhere in this test.
    const button = trigger();
    const next = screen.getByRole("button", { name: "Next card" });
    for (let i = 0; i < 10 && document.activeElement !== button; i += 1) {
      await user.tab();
    }
    expect(document.activeElement).toBe(button);

    await user.keyboard("{Enter}");
    expect(button.getAttribute("aria-expanded")).toBe("true");

    await user.tab();
    expect(document.activeElement).toBe(next);

    await user.keyboard("{Escape}");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    // The panel it opened is gone, so focus belongs on the control that
    // opened it, not on whatever the reader had tabbed to past it.
    expect(document.activeElement).toBe(button);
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
