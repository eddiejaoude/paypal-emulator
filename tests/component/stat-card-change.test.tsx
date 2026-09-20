/**
 * `components/ui/stat-card` — changed-value feedback (#523).
 *
 * A `router.refresh()` re-renders the Overview's figures in place, so a
 * mounted card observes a sync as a `value` prop change, not a remount. The
 * contract's asks for this surface:
 *
 *   • a changed figure gets feedback — a tint on the figure itself, NOT a
 *     count-up: a number tween from zero would claim the metric travelled
 *     from 0, when it moved between two real figures;
 *   • the opening render and an unchanged re-render stay static — the flash
 *     exists to say "this moved", and firing it on first paint says nothing;
 *   • under `prefers-reduced-motion` the same tint is a static colour
 *     change, which the card gets by carrying `motion-reduce:transition-none`
 *     rather than by reading the media query in JS.
 *
 * The component is real: `rerender` stands in for the RSC payload arriving,
 * and fake timers stand in for the highlight's hold-and-release.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { StatCard } from "@/components/ui/stat-card";

const LABEL = "Completed Payments";

function cardValue(): HTMLElement {
  return screen.getByTestId("stat-card-value");
}

describe("StatCard, changed-value feedback", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the opening figure with no tint and no changed marker", () => {
    render(<StatCard label={LABEL} value="9" />);

    // First paint is the baseline: highlighting it would announce a change
    // that never happened.
    expect(cardValue().hasAttribute("data-changed")).toBe(false);
    expect(cardValue().className).not.toContain("bg-sky-500/30");
  });

  it("tints the figure when the value prop changes, then releases it", () => {
    vi.useFakeTimers();
    const { rerender } = render(<StatCard label={LABEL} value="9" />);

    rerender(<StatCard label={LABEL} value="10" />);

    const figure = cardValue();
    expect(figure.hasAttribute("data-changed")).toBe(true);
    expect(figure.className).toContain("bg-sky-500/30");
    expect(figure.textContent).toBe("10");

    // The tint is a flash, not a state: after the arrival window it clears.
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(cardValue().hasAttribute("data-changed")).toBe(false);
    expect(cardValue().className).not.toContain("bg-sky-500/30");
  });

  it("stays static when a refresh brings the same figure", () => {
    const { rerender } = render(<StatCard label={LABEL} value="9" />);

    // The refresh path re-renders with identical props — nothing moved, so
    // nothing may announce.
    rerender(<StatCard label={LABEL} value="9" />);
    expect(cardValue().hasAttribute("data-changed")).toBe(false);
  });

  it("marks the figure a live region so a moving value announces itself", () => {
    render(<StatCard label={LABEL} value="9" />);
    // The tint is colour-only feedback; the polite region is what carries
    // the same fact to a screen reader.
    expect(cardValue().getAttribute("aria-live")).toBe("polite");
  });

  it("keeps the reduced-motion path as tint only, and hover/focus at interaction speed", () => {
    const { container } = render(
      <StatCard label={LABEL} value="9" href="/dashboard/payments" />,
    );

    // Under reduce the tint appears and clears with no transition at all —
    // the contract's "static colour change" rather than a suppressed fade.
    expect(cardValue().className).toContain("motion-reduce:transition-none");

    const card = container.querySelector('[data-testid="stat-card"]');
    // Keyboard focus raises the same treatment a pointer does, at the
    // contract's 120-200ms direct-interaction duration.
    expect(card?.className).toContain("focus-within:bg-zinc-800/60");
    expect(card?.className).toContain("focus-within:border-zinc-700");
    expect(card?.className).toContain("duration-150");
    expect(card?.className).toContain("motion-reduce:transition-none");
  });
});
