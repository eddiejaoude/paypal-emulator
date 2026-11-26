/**
 * The dashboard's delayed navigation feedback (#1200), in
 * components/layout/navigation-progress.tsx: nothing for a navigation that
 * settles at 99ms, the bar and its status line at 100ms, both gone on
 * settle, and one label at a time however many links were clicked. The
 * push path (palette, `g` shortcuts) is e2e/navigation-progress.spec.ts.
 *
 * `useLinkStatus` is replaced by a context each fake link provides, so a
 * test can say which link is pending the way Next does: per link, read from
 * inside it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";

// Imported inside the hoisted block and the mock factory, not statically:
// both run before this file's imports, and the context has to exist by then.
const { LinkPending, push } = await vi.hoisted(async () => {
  const { createContext } = await import("react");
  return { LinkPending: createContext(false), push: vi.fn() };
});

vi.mock("next/link", async () => {
  const { useContext } = await import("react");
  return { useLinkStatus: () => ({ pending: useContext(LinkPending) }) };
});
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
}));

import {
  NavPendingReporter,
  NavigationProgress,
  NavigationProgressProvider,
} from "@/components/layout/navigation-progress";

/** A rail link as far as the reporter can tell: its href and its status. */
interface FakeLink {
  href: string;
  pending: boolean;
}

function Shell({ links }: { links: FakeLink[] }) {
  return (
    <NavigationProgressProvider>
      {links.map((link) => (
        <LinkPending.Provider key={link.href} value={link.pending}>
          <NavPendingReporter href={link.href} />
        </LinkPending.Provider>
      ))}
      <NavigationProgress />
    </NavigationProgressProvider>
  );
}

const PAYMENTS = "/dashboard/payments";
const CUSTOMERS = "/dashboard/customers";

function bar() {
  return screen.queryByTestId("navigation-progress");
}

function label() {
  return screen.getByTestId("navigation-progress-label");
}

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  push.mockReset();
});

describe("the navigation progress", () => {
  it("mounts its status line empty, with no busy state, before any navigation", () => {
    render(<Shell links={[{ href: PAYMENTS, pending: false }]} />);
    expect(label().getAttribute("role")).toBe("status");
    expect(label().hasAttribute("aria-busy")).toBe(false);
    expect(label().textContent).toBe("");
    expect(bar()).toBeNull();
  });

  it("shows nothing when the navigation settles at 99ms", () => {
    const { rerender } = render(
      <Shell links={[{ href: PAYMENTS, pending: true }]} />,
    );
    advance(99);
    expect(bar()).toBeNull();
    expect(label().textContent).toBe("");

    rerender(<Shell links={[{ href: PAYMENTS, pending: false }]} />);
    // Nor later: a settled navigation leaves no timer behind.
    advance(500);
    expect(bar()).toBeNull();
    expect(label().textContent).toBe("");
  });

  it("shows the bar and names the page at 100ms", () => {
    render(<Shell links={[{ href: PAYMENTS, pending: true }]} />);
    advance(100);
    expect(bar()).not.toBeNull();
    expect(bar()?.getAttribute("aria-hidden")).toBe("true");
    expect(label().textContent).toBe("Loading Payments");
    expect(label().hasAttribute("aria-busy")).toBe(false);
  });

  it("clears the bar and empties the status line when the navigation settles", () => {
    const { rerender } = render(
      <Shell links={[{ href: PAYMENTS, pending: true }]} />,
    );
    advance(100);
    expect(bar()).not.toBeNull();

    rerender(<Shell links={[{ href: PAYMENTS, pending: false }]} />);
    expect(bar()).toBeNull();
    expect(label().textContent).toBe("");
  });

  it("replaces the label when a second link is clicked, rather than stacking", () => {
    const { rerender } = render(
      <Shell
        links={[
          { href: PAYMENTS, pending: true },
          { href: CUSTOMERS, pending: false },
        ]}
      />,
    );
    advance(100);
    expect(label().textContent).toBe("Loading Payments");

    // Next reports only the last clicked link as pending: the first one
    // settles as the second one starts.
    rerender(
      <Shell
        links={[
          { href: PAYMENTS, pending: false },
          { href: CUSTOMERS, pending: true },
        ]}
      />,
    );
    // The bar was up, so it stays up through the swap: no blink, and no
    // second 100ms wait for the label.
    expect(bar()).not.toBeNull();
    expect(label().textContent).toBe("Loading Customers");
    expect(screen.getAllByTestId("navigation-progress")).toHaveLength(1);
  });

  it("keeps the second label when the first link settles after it started", () => {
    const { rerender } = render(
      <Shell
        links={[
          { href: PAYMENTS, pending: true },
          { href: CUSTOMERS, pending: false },
        ]}
      />,
    );
    advance(100);
    rerender(
      <Shell
        links={[
          { href: PAYMENTS, pending: true },
          { href: CUSTOMERS, pending: true },
        ]}
      />,
    );
    // Already up, so the replacement does not wait out the delay again.
    expect(bar()).not.toBeNull();
    expect(label().textContent).toBe("Loading Customers");

    rerender(
      <Shell
        links={[
          { href: PAYMENTS, pending: false },
          { href: CUSTOMERS, pending: true },
        ]}
      />,
    );
    expect(bar()).not.toBeNull();
    expect(label().textContent).toBe("Loading Customers");
  });

  it("starts hidden again for a navigation after one that settled", () => {
    const { rerender } = render(
      <Shell
        links={[
          { href: PAYMENTS, pending: true },
          { href: CUSTOMERS, pending: false },
        ]}
      />,
    );
    advance(100);
    rerender(
      <Shell
        links={[
          { href: PAYMENTS, pending: false },
          { href: CUSTOMERS, pending: false },
        ]}
      />,
    );
    rerender(
      <Shell
        links={[
          { href: PAYMENTS, pending: false },
          { href: CUSTOMERS, pending: true },
        ]}
      />,
    );
    expect(bar()).toBeNull();
    expect(label().textContent).toBe("");
    advance(100);
    expect(label().textContent).toBe("Loading Customers");
  });
});
