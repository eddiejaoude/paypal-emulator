import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  collapsibleNavGroupFor,
  collapsibleNavGroups,
  isNavItemActive,
  navGroups,
  navItemForShortcut,
  navItems,
  navLabel,
  parseOpenNavGroups,
  serializeOpenNavGroups,
  type NavKey,
} from "@/components/layout/nav-items";

/**
 * `components/layout/nav-items.ts` is the one definition of the dashboard's
 * pages: the rail renders it grouped, and the palette / go-to shortcuts read
 * the same array. These are the invariants that make a second hand-written
 * list unnecessary — and the active rule, which used to live inline in the
 * rail's render loop where nothing could test it.
 */

describe("the shared nav list", () => {
  it("puts every item bar the top-level rows in exactly one group", () => {
    // The three cross-product views stay above the task-oriented groups:
    // Overview and Journeys (#445), and Activity since #1021.
    const topLevel = navItems.filter((item) => item.group === null);
    expect(topLevel.map((item) => item.key)).toEqual([
      "overview",
      "journeys",
      "activity",
    ]);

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

  it("does not confuse sibling routes with shared text prefixes", () => {
    expect(isNavItemActive("/dashboard/sandbox", "/dashboard/sandboxes")).toBe(
      false,
    );
    expect(
      isNavItemActive("/dashboard/sandboxes", "/dashboard/sandboxes"),
    ).toBe(true);
    expect(
      isNavItemActive("/dashboard/payments", "/dashboard/payments/PAY-1"),
    ).toBe(true);
  });

  it("groups every destination in the #1021 navigation order", () => {
    const labels = (group: string | null) =>
      navItems.filter((item) => item.group === group).map((item) => item.label);

    // Activity is always shown beside Overview and Journeys (#1021).
    expect(labels(null)).toEqual(["Overview", "Journeys", "Activity"]);
    expect([...navGroups]).toEqual(["Build & test", "Resources", "Observe"]);
    expect(labels("Build & test")).toEqual([
      "Connect",
      "Test Lab",
      "API Explorer",
      "Workflows",
      "Catalog",
      "Accounts",
    ]);
    expect(labels("Resources")).toEqual([
      "Payments",
      "Subscriptions",
      "Customers",
      "Disputes",
      "Invoices",
      "Payouts",
    ]);
    expect(labels("Observe")).toEqual([
      "Webhooks",
      "API Requests",
      "Health",
      "Sandboxes",
      "Sync History",
    ]);
  });

  it("keys and hrefs identify one page each", () => {
    const keys = navItems.map((item) => item.key);
    const hrefs = navItems.map((item) => item.href);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  it("gives every page a unique go-to letter that is never the chord key", () => {
    const letters = navItems.map((item) => item.shortcut);
    // `g w`, `g p`, … — a repeated letter would make one page unreachable,
    // and `g` itself would be a chord that opens on its own prefix.
    expect(new Set(letters).size, letters.join(" ")).toBe(letters.length);
    for (const item of navItems) {
      expect(item.shortcut, item.key).toMatch(/^[a-z]$/);
      expect(item.shortcut, item.key).not.toBe("g");
    }
  });

  it("resolves a letter back to its page, and nothing for an unclaimed one", () => {
    for (const item of navItems) {
      expect(navItemForShortcut(item.shortcut)).toBe(item);
    }
    // `g` is reserved as the chord prefix, so no page answers to it.
    expect(navItemForShortcut("g")).toBeUndefined();
    expect(navItemForShortcut("z")).toBeUndefined();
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

  it("resolves a label for every key, which is what page titles read", () => {
    // Enumerated rather than derived from navItems: this is the list that
    // makes navLabel's lookup total, so adding a NavKey without a row fails
    // here (a type error on the record) instead of at request time, where
    // the page's `metadata` would throw.
    const everyKey: Record<NavKey, true> = {
      overview: true,
      activity: true,
      journeys: true,
      connect: true,
      sandbox: true,
      explorer: true,
      workflows: true,
      catalog: true,
      payments: true,
      subscriptions: true,
      customers: true,
      disputes: true,
      invoices: true,
      payouts: true,
      webhooks: true,
      requests: true,
      health: true,
      logs: true,
      sandboxes: true,
      accounts: true,
    };

    for (const key of Object.keys(everyKey) as NavKey[]) {
      expect(
        navItems.some((item) => item.key === key),
        key,
      ).toBe(true);
      expect(navLabel(key), key).toMatch(/\S/);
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

describe("folding the rail's sections", () => {
  it("folds only Resources and Observe, never the starting path", () => {
    expect([...collapsibleNavGroups]).toEqual(["Resources", "Observe"]);
  });

  it("round-trips the open sections through the cookie value", () => {
    for (const open of [
      [],
      ["Resources"],
      ["Observe"],
      ["Resources", "Observe"],
    ] as const) {
      expect(parseOpenNavGroups(serializeOpenNavGroups(new Set(open)))).toEqual(
        open,
      );
    }
  });

  it("reads a missing, empty or tampered cookie as every section folded", () => {
    expect(parseOpenNavGroups(undefined)).toEqual([]);
    expect(parseOpenNavGroups("")).toEqual([]);
    // A section name rather than its token, a non-foldable section, and a
    // near miss are all ignored; the one valid token survives.
    expect(parseOpenNavGroups("Resources,build,observe ,observe")).toEqual([
      "Observe",
    ]);
  });

  it("names the folded section that owns a page, including its detail pages", () => {
    expect(collapsibleNavGroupFor("/dashboard/payments")).toBe("Resources");
    expect(collapsibleNavGroupFor("/dashboard/payments/PAY-1")).toBe(
      "Resources",
    );
    expect(collapsibleNavGroupFor("/dashboard/logs")).toBe("Observe");
  });

  it("names no section for a top-level row, Build & test, or a non-nav page", () => {
    expect(collapsibleNavGroupFor("/dashboard")).toBeNull();
    expect(collapsibleNavGroupFor("/dashboard/activity")).toBeNull();
    expect(collapsibleNavGroupFor("/dashboard/sandbox")).toBeNull();
    expect(collapsibleNavGroupFor("/docs")).toBeNull();
  });
});
