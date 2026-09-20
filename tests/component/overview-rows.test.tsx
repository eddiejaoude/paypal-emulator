/**
 * `components/dashboard/fresh-rows` — new-row arrival highlights on the
 * Overview's recent lists (#523).
 *
 * The page is a Server Component, so a `router.refresh()` re-renders the
 * lists in place: rows that survive keep their keys and never remount, a
 * genuinely new row mounts a new FreshRow. The seen-set plus the provider's
 * painted flag are what let a row tell those apart, which is the contract's
 * "real new-row highlights by stable ids":
 *
 *   • the opening cohort and rows a refresh re-renders unchanged stay
 *     static — first paint is the baseline, not an arrival;
 *   • a row whose id the list has not seen gets the tint, faded in a frame
 *     after mount, held briefly, then released inside the contract's
 *     500-800ms arrival window;
 *   • under `prefers-reduced-motion` the tint is a static colour change —
 *     `motion-reduce:transition-none` on the row, no JS media query.
 *
 * `rerender` stands in for the refreshed RSC payload arriving with one more
 * row; fake timers stand in for the frame and the highlight's
 * hold-and-release (vitest fakes requestAnimationFrame under jsdom).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { FreshRow, FreshRowsProvider } from "@/components/dashboard/fresh-rows";

function List({ ids }: { ids: string[] }) {
  return (
    <FreshRowsProvider>
      <ul>
        {ids.map((id) => (
          <FreshRow key={id} id={id}>
            <a href={`/row/${id}`}>{id}</a>
          </FreshRow>
        ))}
      </ul>
    </FreshRowsProvider>
  );
}

function rows(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll("li")];
}

function rowAt(container: HTMLElement, index: number): HTMLElement {
  const li = rows(container)[index];
  if (!li) throw new Error(`expected a row at index ${index}`);
  return li;
}

function isFresh(li: HTMLElement): boolean {
  return li.hasAttribute("data-fresh");
}

/** Let the row's arrival frame run — the tint is applied a frame after mount. */
function paintAFrame() {
  act(() => {
    vi.advanceTimersByTime(20);
  });
}

describe("FreshRowsProvider / FreshRow", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the opening cohort static — no row arrives on first paint", () => {
    const { container } = render(<List ids={["p-1", "p-2"]} />);

    for (const li of rows(container)) {
      expect(isFresh(li)).toBe(false);
      expect(li.className).not.toContain("bg-sky-500/25");
    }
  });

  it("tints only the row whose id is new when a refresh adds one", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<List ids={["p-1", "p-2"]} />);

    rerender(<List ids={["p-1", "p-2", "p-3"]} />);
    paintAFrame();

    const [first, second, third] = [
      rowAt(container, 0),
      rowAt(container, 1),
      rowAt(container, 2),
    ];
    // The rows the page already held are untouched — their components never
    // remounted, and their ids were in the seen-set regardless.
    expect(isFresh(first)).toBe(false);
    expect(isFresh(second)).toBe(false);
    expect(isFresh(third)).toBe(true);
    expect(third.className).toContain("bg-sky-500/25");
  });

  it("releases the tint after the arrival window", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<List ids={["p-1"]} />);

    rerender(<List ids={["p-1", "p-2"]} />);
    paintAFrame();
    expect(isFresh(rowAt(container, 1))).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1200);
    });
    const li = rowAt(container, 1);
    expect(isFresh(li)).toBe(false);
    expect(li.className).not.toContain("bg-sky-500/25");
  });

  it("does not re-announce a row that left the list and came back", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<List ids={["p-1", "p-2"]} />);

    // p-2 drops out of the window, then returns: seen once, recognised
    // forever for this visit — it is a returning row, not a new one.
    rerender(<List ids={["p-1"]} />);
    rerender(<List ids={["p-1", "p-2"]} />);
    paintAFrame();

    for (const li of rows(container)) {
      expect(isFresh(li)).toBe(false);
    }
  });

  it("carries the reduced-motion contract on the row itself", () => {
    const { container } = render(<List ids={["p-1"]} />);

    const li = rowAt(container, 0);
    // The fade is a colour transition; under reduce the same tint snaps on
    // and off instead, which is the static feedback the contract keeps.
    expect(li.className).toContain(
      "transition-[background-color,border-color,box-shadow]",
    );
    expect(li.className).toContain("duration-[1200ms]");
    expect(li.className).toContain("motion-reduce:transition-none");
  });

  it("renders plainly outside a provider", () => {
    // A row with no list around it has nothing to compare against: it is
    // never fresh, and it must not crash for lacking the context.
    const { container } = render(
      <ul>
        <FreshRow id="p-1">
          <a href="/row/p-1">p-1</a>
        </FreshRow>
      </ul>,
    );
    expect(isFresh(rowAt(container, 0))).toBe(false);
  });
});
