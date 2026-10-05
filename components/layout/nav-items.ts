/**
 * The dashboard navigation, as data.
 *
 * It lives here rather than inside `sidebar.tsx` so the surfaces that are not
 * the rail — the command palette, keyboard "go to" shortcuts, the header — can
 * read ONE definition of the pages and their grouping without importing a
 * client component (and its eighteen inline icons) to get at it.
 *
 * Deliberately icon-free: an icon is a rendering decision, so `sidebar.tsx`
 * keeps the `NavKey → icon` map and the type below makes a missing entry a
 * type error.
 */

/** The rail's section headings, in the order they are rendered. */
export type NavGroup = "Build & test" | "Resources" | "Observe";

/**
 * Stable per-item id. Not the href: a route can move (`/dashboard/logs` is
 * labelled "Sync History") without invalidating whatever a consumer keyed off
 * it — icons here, shortcut bindings and recent-page lists elsewhere.
 */
export type NavKey =
  | "overview"
  | "activity"
  | "journeys"
  | "connect"
  | "sandbox"
  | "explorer"
  | "workflows"
  | "catalog"
  | "payments"
  | "subscriptions"
  | "customers"
  | "disputes"
  | "invoices"
  | "payouts"
  | "webhooks"
  | "requests"
  | "health"
  | "logs"
  | "accounts"
  | "sandboxes";

export interface NavItem {
  key: NavKey;
  label: string;
  href: string;
  /** The section it sits under; `null` for the top-level rows. */
  group: NavGroup | null;
  /**
   * The letter that follows `g` to jump here (#102), and the hint the rail
   * and the command palette show.
   *
   * One lowercase letter, unique across the list, and never `g` itself —
   * `g g` would be a chord that opens its own prefix. Taken from the label
   * where that letter is free, otherwise from another letter of the word:
   * Catalog is `a`, Customers is `u`, Subscriptions is `b` (billing),
   * Payouts is `y`, Activity is `t`, and Accounts is `n`.
   * `tests/unit/nav-items.test.ts` holds the rules.
   */
  shortcut: string;
}

/** Section order, top to bottom. Overview and Journeys sit above all three. */
export const navGroups: readonly NavGroup[] = [
  "Build & test",
  "Resources",
  "Observe",
];

/**
 * Every dashboard page in the rail, in render order.
 *
 * The static grouping keeps all nineteen destinations visible (#445).
 * Overview and Journeys are cross-product views. Build & test holds the
 * surfaces that configure or exercise an integration, Resources holds PayPal
 * object collections, and Observe holds the chronological and diagnostic
 * evidence produced by those actions.
 */
export const navItems: readonly NavItem[] = [
  {
    key: "overview",
    label: "Overview",
    href: "/dashboard",
    group: null,
    shortcut: "o",
  },
  {
    key: "journeys",
    label: "Journeys",
    href: "/dashboard/journeys",
    group: null,
    shortcut: "j",
  },

  {
    key: "connect",
    label: "Connect",
    href: "/dashboard/connect",
    group: "Build & test",
    shortcut: "c",
  },
  {
    key: "sandbox",
    // "Test Lab" (#6): the page targets the emulator OR the sandbox, so the
    // label cannot claim one of them. The route stays /dashboard/sandbox
    // because every ?simulate= deep link and spec depends on it.
    label: "Test Lab",
    href: "/dashboard/sandbox",
    group: "Build & test",
    shortcut: "s",
  },
  {
    key: "explorer",
    // Test Lab drives the flows Studio has forms for; API Explorer drives
    // anything in PayPal's published catalog. Both make calls.
    label: "API Explorer",
    href: "/dashboard/explorer",
    group: "Build & test",
    shortcut: "e",
  },
  {
    key: "workflows",
    // The developer's own saved sequences of Explorer and recorded calls,
    // so it sits after the Explorer that builds their steps (#361). `f`
    // (workFlows): `w` is Webhooks, `o` Overview, `r` API Requests, and
    // `k` reads as nothing.
    label: "Workflows",
    href: "/dashboard/workflows",
    group: "Build & test",
    shortcut: "f",
  },
  {
    key: "catalog",
    label: "Catalog",
    href: "/dashboard/catalog",
    group: "Build & test",
    shortcut: "a",
  },
  {
    key: "accounts",
    label: "Accounts",
    href: "/dashboard/accounts",
    // Sandbox account credentials and test card data support Test Lab and
    // application testing, so this belongs beside the tools that use them.
    group: "Build & test",
    shortcut: "n",
  },

  {
    key: "payments",
    label: "Payments",
    href: "/dashboard/payments",
    group: "Resources",
    shortcut: "p",
  },
  {
    key: "subscriptions",
    label: "Subscriptions",
    href: "/dashboard/subscriptions",
    group: "Resources",
    shortcut: "b",
  },
  {
    key: "customers",
    label: "Customers",
    href: "/dashboard/customers",
    group: "Resources",
    shortcut: "u",
  },
  {
    key: "disputes",
    label: "Disputes",
    href: "/dashboard/disputes",
    group: "Resources",
    shortcut: "d",
  },
  {
    key: "invoices",
    label: "Invoices",
    href: "/dashboard/invoices",
    group: "Resources",
    shortcut: "i",
  },
  {
    key: "payouts",
    label: "Payouts",
    href: "/dashboard/payouts",
    group: "Resources",
    shortcut: "y",
  },

  {
    key: "activity",
    label: "Activity",
    href: "/dashboard/activity",
    group: "Observe",
    shortcut: "t",
  },
  {
    key: "webhooks",
    label: "Webhooks",
    href: "/dashboard/webhooks",
    group: "Observe",
    shortcut: "w",
  },
  {
    key: "requests",
    label: "API Requests",
    href: "/dashboard/requests",
    group: "Observe",
    shortcut: "r",
  },
  {
    key: "health",
    label: "Health",
    href: "/dashboard/health",
    group: "Observe",
    shortcut: "h",
  },
  {
    key: "sandboxes",
    label: "Sandboxes",
    href: "/dashboard/sandboxes",
    group: "Observe",
    shortcut: "x",
  },
  {
    key: "logs",
    label: "Sync History",
    href: "/dashboard/logs",
    group: "Observe",
    shortcut: "l",
  },
];

/**
 * Whether `href` is the page `pathname` is on. Overview matches exactly —
 * every other route starts with `/dashboard`, so a prefix test would light it
 * up on all of them — and the rest match by prefix so detail pages
 * (`/dashboard/payments/[id]`) keep their section highlighted.
 */
export function isNavItemActive(href: string, pathname: string): boolean {
  return href === "/dashboard"
    ? pathname === "/dashboard"
    : pathname.startsWith(href);
}

/**
 * The label for a page, by key — the document title each dashboard route
 * feeds to Next `metadata` (#7).
 *
 * Exists so a page's name is defined once, here, for every surface: the rail,
 * the drawer, the palette and the browser tab. Keyed rather than looked up by
 * href because a route can move without renaming the page.
 */
export function navLabel(key: NavKey): string {
  // Non-null: NavKey is a closed union and the list above covers all of it,
  // which tests/unit/nav-items.test.ts holds true.
  return navItems.find((item) => item.key === key)!.label;
}

/**
 * The page `g` + `letter` goes to, or `undefined` for a letter nothing claims.
 *
 * A linear scan over eighteen items on one keystroke: a prebuilt map would be
 * a second copy of the same data for no measurable win, and this way a letter
 * added to `navItems` is live with no other edit.
 */
export function navItemForShortcut(letter: string): NavItem | undefined {
  return navItems.find((item) => item.shortcut === letter);
}
