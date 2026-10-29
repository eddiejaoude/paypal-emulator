import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Explanation } from "@/components/ui/explanation";

const COPY =
  "PayPal Emulator forwarded the event and your endpoint returned 2xx.";

function renderExplanation() {
  return render(
    <>
      <Explanation explanation={COPY}>DELIVERED</Explanation>
      <button type="button">Outside</button>
    </>,
  );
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

  it("opens above the trigger by default, and below it when asked", async () => {
    const user = userEvent.setup();
    const { unmount } = renderExplanation();
    await user.tab();
    expect(panel().classList).toContain("bottom-full");
    expect(panel().classList).not.toContain("top-full");
    unmount();

    // A trigger near the top of the page opens downwards, so the panel is
    // not drawn under the sticky header (#1231).
    render(
      <Explanation explanation={COPY} side="bottom">
        DELIVERED
      </Explanation>,
    );
    await user.tab();
    expect(panel().classList).toContain("top-full");
    expect(panel().classList).not.toContain("bottom-full");
  });

  it("opens on click and closes on a second click", async () => {
    const user = userEvent.setup();
    renderExplanation();

    await user.click(trigger());
    expect(trigger().getAttribute("aria-expanded")).toBe("true");

    await user.click(trigger());
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(panel().className).toBe("sr-only");
  });

  it("closes when focus moves outside after a click", async () => {
    const user = userEvent.setup();
    renderExplanation();

    await user.click(trigger());
    await user.click(screen.getByRole("button", { name: "Outside" }));

    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(panel().className).toBe("sr-only");
  });

  it("closes when blur has no next focus target", async () => {
    const user = userEvent.setup();
    renderExplanation();

    await user.click(trigger());
    fireEvent.blur(trigger(), { relatedTarget: null });

    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(panel().className).toBe("sr-only");
  });

  it("preserves a parent row click handler", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <div onClick={onClick}>
        <Explanation explanation={COPY}>DELIVERED</Explanation>
      </div>,
    );

    await user.click(trigger());

    expect(onClick).toHaveBeenCalledOnce();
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
