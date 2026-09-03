import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  isNavItemActive,
  navGroups,
  navItems,
} from "@/components/layout/nav-items";

/**
 * `components/layout/nav-items.ts` is the one definition of the dashboard's
 * pages: the rail renders it grouped, and the palette / go-to shortcuts read
 * the same array. These are the invariants that make a second hand-written
 * list unnecessary — and the active rule, which used to live inline in the
 * rail's render loop where nothing could test it.
 */

describe("the shared nav list", () => {
  it("puts every item bar Overview in exactly one group", () => {
    const topLevel = navItems.filter((item) => item.group === null);
    expect(topLevel.map((item) => item.key)).toEqual(["overview"]);

    for (const item of navItems) {
      if (item.group === null) continue;
      expect(navGroups, item.key).toContain(item.group);
    }

    // An empty group would render a heading with no rows under it.
    for (const group of navGroups) {
      expect(
        navItems.filter((item) => item.group === group).length,
        group,
      ).toBeGreaterThan(0);
    }
  });

  it("groups the pages the way #96 asked for, in nav order", () => {
    const labels = (group: string) =>
      navItems.filter((item) => item.group === group).map((item) => item.label);

    expect([...navGroups]).toEqual(["Build", "Inspect", "System"]);
    expect(labels("Build")).toEqual(["Connect", "Sandbox", "Catalog"]);
    expect(labels("Inspect")).toEqual([
      "Payments",
      "Subscriptions",
      "Customers",
      "Disputes",
      "Webhooks",
      "API Requests",
    ]);
    expect(labels("System")).toEqual(["Health", "Sync History", "Accounts"]);
  });

  it("keys and hrefs identify one page each", () => {
    const keys = navItems.map((item) => item.key);
    const hrefs = navItems.map((item) => item.href);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  it("points every item at a dashboard route that exists", () => {
    for (const { key, href } of navItems) {
      expect(href, key).toMatch(/^\/dashboard(\/|$)/);
      const dir = resolve(__dirname, "../../app", href.replace(/^\//, ""));
      expect(existsSync(resolve(dir, "page.tsx")), `${key} → ${href}`).toBe(
        true,
      );
    }
  });
});

describe("isNavItemActive", () => {
  it("lights up Overview only on Overview", () => {
    expect(isNavItemActive("/dashboard", "/dashboard")).toBe(true);
    // Every other route is under /dashboard, so a prefix test here would
    // leave Overview highlighted on all of them.
    expect(isNavItemActive("/dashboard", "/dashboard/payments")).toBe(false);
  });

  it("keeps a section highlighted on its detail pages", () => {
    expect(isNavItemActive("/dashboard/payments", "/dashboard/payments")).toBe(
      true,
    );
    expect(
      isNavItemActive("/dashboard/payments", "/dashboard/payments/PAY-1"),
    ).toBe(true);
    expect(
      isNavItemActive("/dashboard/customers", "/dashboard/payments/PAY-1"),
    ).toBe(false);
  });
});
