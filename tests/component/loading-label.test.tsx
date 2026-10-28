/**
 * The dashboard skeleton's screen-reader text (#855), in
 * components/layout/loading-label.tsx: a loading state names what is
 * loading, and only names a page the rail actually lists.
 */
import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

import { LoadingLabel } from "@/components/layout/loading-label";

let currentPath = "/dashboard/payments";

vi.mock("next/navigation", () => ({
  usePathname: () => currentPath,
}));

function labelAt(pathname: string): string | null {
  currentPath = pathname;
  const { container, unmount } = render(<LoadingLabel />);
  const text = container.textContent;
  unmount();
  return text;
}

describe("the dashboard loading label", () => {
  it("names a nav page by its rail label: /dashboard/payments reads Loading Payments", () => {
    expect(labelAt("/dashboard/payments")).toBe("Loading Payments");
  });

  it.each([
    ["/dashboard", "Loading Overview"],
    ["/dashboard/logs", "Loading Sync History"],
    ["/dashboard/sandbox", "Loading Test Lab"],
  ])(
    "uses the rail label, not the route segment: %s reads %s",
    (pathname, label) => {
      expect(labelAt(pathname)).toBe(label);
    },
  );

  it("falls back for an unknown route: /dashboard/invoices/INV2-XXXX reads Loading this page", () => {
    expect(labelAt("/dashboard/invoices/INV2-XXXX")).toBe("Loading this page");
  });

  it.each([
    "/dashboard/payments/ORDER-1",
    "/dashboard/journeys/examples/successful-checkout",
  ])(
    "matches exactly, so a detail route under a nav item does not borrow its name: %s reads Loading this page",
    (pathname) => {
      expect(labelAt(pathname)).toBe("Loading this page");
    },
  );

  it.each([
    // in the rail's footer, not its nav list
    "/dashboard/settings",
    // a sibling that only shares a prefix with /dashboard/payments
    "/dashboard/paymentsx",
    "",
  ])("falls back for a page the rail does not list: %j", (pathname) => {
    expect(labelAt(pathname)).toBe("Loading this page");
  });
});
