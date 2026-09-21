import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Explanation } from "@/components/ui/explanation";

const COPY = "Studio forwarded the event and your endpoint returned 2xx.";

function renderExplanation() {
  return render(<Explanation explanation={COPY}>DELIVERED</Explanation>);
}

function trigger(): HTMLButtonElement {
  return screen.getByRole("button", { name: "DELIVERED" });
}

function panel(): HTMLElement {
  const id = trigger().getAttribute("aria-describedby");
  if (!id) throw new Error("The explanation trigger has no description");
  const element = document.getElementById(id);
  if (!element) throw new Error("The explanation panel is missing");
  return element;
}

describe("Explanation", () => {
  it("links its trigger to the explanation and shows it on keyboard focus", async () => {
    const user = userEvent.setup();
    const { container } = renderExplanation();

    await user.tab();

    expect(document.activeElement).toBe(trigger());
    expect(trigger().getAttribute("aria-describedby")).toBe(panel().id);
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(panel().textContent).toBe(COPY);
    expect(panel().className).not.toBe("sr-only");
    expect(container.querySelector("[title]")).toBeNull();
  });

  it("dismisses on Escape without moving focus or breaking the description", async () => {
    const user = userEvent.setup();
    renderExplanation();

    await user.tab();
    await user.keyboard("{Escape}");

    expect(document.activeElement).toBe(trigger());
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(trigger().getAttribute("aria-describedby")).toBe(panel().id);
    expect(panel().className).toBe("sr-only");
  });

  it("keeps the explanation open when the pointer leaves a focused trigger", async () => {
    const user = userEvent.setup();
    renderExplanation();

    await user.tab();
    await user.hover(trigger());
    await user.unhover(trigger());

    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(panel().className).not.toBe("sr-only");
  });
});
