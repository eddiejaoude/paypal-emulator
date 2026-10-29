/**
 * What a slow dashboard navigation announces (#855, #1200), in
 * components/layout/loading-label.tsx: a loading state names what is
 * loading, and only names a page the rail actually lists. Read from the
 * href being followed, since the URL does not move until the page commits.
 */
import { describe, expect, it } from "vitest";

import { loadingLabelFor } from "@/components/layout/loading-label";

describe("the dashboard loading label", () => {
  it("names a nav page by its rail label: /dashboard/payments reads Loading Payments", () => {
    expect(loadingLabelFor("/dashboard/payments")).toBe("Loading Payments");
  });

  it.each([
    ["/dashboard/payments?page=2", "Loading Payments"],
    ["/dashboard/payments#row-3", "Loading Payments"],
    ["/dashboard/health?window=7d#history", "Loading Health"],
  ])(
    "strips the query and the hash before matching: %s reads %s",
    (href, label) => {
      expect(loadingLabelFor(href)).toBe(label);
    },
  );

  it.each([
    ["/dashboard", "Loading Overview"],
    ["/dashboard/logs", "Loading Sync History"],
    ["/dashboard/sandbox", "Loading Test Lab"],
  ])(
    "uses the rail label, not the route segment: %s reads %s",
    (href, label) => {
      expect(loadingLabelFor(href)).toBe(label);
    },
  );

  it("falls back for an unknown route: /dashboard/invoices/INV2-XXXX reads Loading this page", () => {
    expect(loadingLabelFor("/dashboard/invoices/INV2-XXXX")).toBe(
      "Loading this page",
    );
  });

  it.each([
    "/dashboard/payments/ORDER-1",
    "/dashboard/journeys/examples/successful-checkout",
  ])(
    "matches exactly, so a detail route under a nav item does not borrow its name: %s reads Loading this page",
    (href) => {
      expect(loadingLabelFor(href)).toBe("Loading this page");
    },
  );

  it.each([
    // in the rail's footer, not its nav list
    "/dashboard/settings",
    // a sibling that only shares a prefix with /dashboard/payments
    "/dashboard/paymentsx",
    // off the dashboard: the rail's Docs link
    "/docs",
    "",
  ])("falls back for a page the rail does not list: %j", (href) => {
    expect(loadingLabelFor(href)).toBe("Loading this page");
  });
});
