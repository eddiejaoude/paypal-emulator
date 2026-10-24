/**
 * `components/layout/page-transition` — which URL changes remount the page.
 *
 * The key is the children slot's active segments, so a navigation is an
 * exit/enter pair. The one URL change that is not a navigation away is an
 * intercepted route filling the dashboard's @modal slot: the URL becomes
 * /approve while the children slot keeps the page beneath the overlay. Keyed
 * on the pathname, that page remounted and lost its client state, the Test
 * Lab's created order id among it (#1022).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PageTransition } from "@/components/layout/page-transition";

/** What the children slot shows, as Next reports it to the dashboard layout. */
let childrenSegments = ["sandbox"];
vi.mock("next/navigation", () => ({
  useSelectedLayoutSegments: (slot = "children") =>
    slot === "children" ? childrenSegments : [],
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
  childrenSegments = ["sandbox"];
});

describe("PageTransition", () => {
  it("keeps the page mounted while an overlay fills the other slot", async () => {
    const { rerender } = render(page());
    await userEvent.click(screen.getByRole("button"));

    // Opening and closing the overlay: the URL moves to /approve and back,
    // the children slot's segments do not.
    rerender(page());
    rerender(page());
    expect(screen.getByRole("button").textContent).toBe("Pressed 1");
  });

  it("boundary: a navigation to another page still remounts it", async () => {
    const { rerender } = render(page());
    await userEvent.click(screen.getByRole("button"));

    childrenSegments = ["payments"];
    rerender(page());
    expect(screen.getByRole("button").textContent).toBe("Pressed 0");
  });

  it("boundary: a dynamic segment change is a navigation too", async () => {
    childrenSegments = ["payments", "ORD-A"];
    const { rerender } = render(page());
    await userEvent.click(screen.getByRole("button"));

    childrenSegments = ["payments", "ORD-B"];
    rerender(page());
    expect(screen.getByRole("button").textContent).toBe("Pressed 0");
  });
});
