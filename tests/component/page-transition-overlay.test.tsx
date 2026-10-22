/**
 * `components/layout/page-transition` — which URL changes remount the page.
 *
 * The key is the pathname, so a navigation is an exit/enter pair. The one
 * URL change that is not a navigation away is an intercepted route filling
 * the dashboard's @modal slot: the URL becomes /approve while the page stays
 * beneath the overlay. Keyed on the raw pathname, that page remounted and
 * lost its client state, the Test Lab's created order id among it (#1022).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PageTransition } from "@/components/layout/page-transition";

let pathname = "/dashboard/sandbox";
let overlay: string | null = null;
vi.mock("next/navigation", () => ({
  usePathname: () => pathname,
  useSelectedLayoutSegment: (slot: string) =>
    slot === "modal" ? overlay : null,
}));

/** Client state that survives only if its instance does. */
function Counter() {
  const [count, setCount] = useState(0);
  return (
    <button type="button" onClick={() => setCount(count + 1)}>
      {`Pressed ${count}`}
    </button>
  );
}

function page() {
  return (
    <PageTransition>
      <Counter />
    </PageTransition>
  );
}

beforeEach(() => {
  pathname = "/dashboard/sandbox";
  overlay = null;
});

describe("PageTransition", () => {
  it("keeps the page mounted while an intercepted overlay masks the URL, and after it closes", async () => {
    const { rerender } = render(page());
    await userEvent.click(screen.getByRole("button"));
    expect(screen.getByRole("button").textContent).toBe("Pressed 1");

    pathname = "/approve";
    overlay = "(...)approve";
    rerender(page());
    expect(screen.getByRole("button").textContent).toBe("Pressed 1");

    pathname = "/dashboard/sandbox";
    overlay = null;
    rerender(page());
    expect(screen.getByRole("button").textContent).toBe("Pressed 1");
  });

  it("boundary: a navigation to another page still remounts it", async () => {
    const { rerender } = render(page());
    await userEvent.click(screen.getByRole("button"));

    pathname = "/dashboard/payments";
    rerender(page());
    expect(screen.getByRole("button").textContent).toBe("Pressed 0");
  });
});
