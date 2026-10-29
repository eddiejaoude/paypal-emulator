/**
 * The rail's sliding position marker (#523), in components/layout/sidebar.tsx.
 *
 * The marker's contract is positional honesty: it exists exactly where a nav
 * row claims active, and nowhere when nothing is active — including a route
 * the rail does not own (/docs lives in the footer, not the nav). jsdom has
 * no layout, so the measurement lands at 0/0; what is asserted is the wiring
 * (one marker, one flagged row, the right row) rather than pixel geometry.
 */
import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

import { Sidebar } from "@/components/layout/sidebar";
import { ToastProvider } from "@/components/ui/toast";
import { NavDrawerProvider } from "@/components/layout/nav-drawer";
import { NavigationProgressProvider } from "@/components/layout/navigation-progress";

let currentPath = "/dashboard/payments";

vi.mock("next/navigation", () => ({
  usePathname: () => currentPath,
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/app/actions/sync", () => ({
  loadMockData: vi.fn(),
  switchToSandbox: vi.fn(),
  syncAll: vi.fn(),
}));

function rail() {
  render(
    <ToastProvider>
      <NavDrawerProvider>
        <NavigationProgressProvider>
          <Sidebar environment="sandbox" healthContextKey="sandbox:none" />
        </NavigationProgressProvider>
      </NavDrawerProvider>
    </ToastProvider>,
  );
  return document.querySelector("aside")!;
}

describe("the sliding nav marker", () => {
  it("flags exactly the active row and parks the marker beside it", () => {
    const aside = rail();

    const flagged = aside.querySelectorAll('a[data-nav-active="true"]');
    expect(flagged).toHaveLength(1);
    expect(flagged[0]!.getAttribute("href")).toBe("/dashboard/payments");

    expect(aside.querySelector(".nav-marker")).not.toBeNull();
  });

  it("matches a detail page to its section, the same rule the row colour uses", () => {
    currentPath = "/dashboard/journeys/j-9";
    const aside = rail();

    expect(
      aside.querySelector('a[data-nav-active="true"]')!.getAttribute("href"),
    ).toBe("/dashboard/journeys");
    expect(aside.querySelector(".nav-marker")).not.toBeNull();
  });

  it("draws no marker where the nav owns no row", () => {
    currentPath = "/docs";
    const aside = rail();

    expect(aside.querySelector('a[data-nav-active="true"]')).toBeNull();
    expect(aside.querySelector(".nav-marker")).toBeNull();
  });
});
