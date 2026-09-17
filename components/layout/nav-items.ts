/**
 * The dashboard navigation, as data.
 *
 * It lives here rather than inside `sidebar.tsx` so the surfaces that are not
 * the rail — the command palette, keyboard "go to" shortcuts, the header — can
 * read ONE definition of the pages and their grouping without importing a
 * client component (and its thirteen inline icons) to get at it.
 *
 * Deliberately icon-free: an icon is a rendering decision, so `sidebar.tsx`
 * keeps the `NavKey → icon` map and the type below makes a missing entry a
 * type error.
 */

/** The rail's section headings, in the order they are rendered. */
export type NavGroup = "Build" | "Inspect" | "System";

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
  | "accounts";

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
   * Payouts is `y`.
   * `tests/unit/nav-items.test.ts` holds the rules.
   */
  shortcut: string;
}

/** Section order, top to bottom. Overview and Activity sit above all three. */
export const navGroups: readonly NavGroup[] = ["Build", "Inspect", "System"];

/**
 * Every dashboard page in the rail, in render order.
 *
 * The grouping is the point (#96): "Build" is where you make things happen,
 * "Inspect" is the views over what happened, and "System" is Studio's own
 * plumbing. Journeys sits in Inspect, not Build, because a journey makes no
 * call of its own: unlike the Test Lab or the Explorer, which drive PayPal
 * themselves, recording only marks which of your own traffic to correlate,
 * and inspecting an id you never recorded is a pure read. Thirteen items in
 * one flat list buried the Test Lab, the primary do-things page, second from
 * the bottom.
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
    key: "activity",
    label: "Activity",
    href: "/dashboard/activity",
    // Ungrouped, beside Overview: the feed spans all three sections — a
    // payment, its webhook and a new subscriber are Inspect, Inspect and
    // Inspect only by accident — and it is the rail's own panel written
    // large, which sits above the groups too. It is also the one row that
    // carries a count, and a badge inside a group's list would read as a
    // count for that group.
    group: null,
    // `a` is Catalog, `c` is Connect, `i` is Invoices, `y` is Payouts: the
    // `t` of acTivity is what is left, and it is the letter of the word.
    shortcut: "t",
  },

  {
    key: "connect",
    label: "Connect",
    href: "/dashboard/connect",
    group: "Build",
    shortcut: "c",
  },
  {
    key: "sandbox",
    // "Test Lab" (#6): the page targets the emulator OR the sandbox, so the
    // label cannot claim one of them. The ROUTE stays /dashboard/sandbox —
    // every ?simulate= deep link and spec depends on it.
    label: "Test Lab",
    href: "/dashboard/sandbox",
    group: "Build",
    shortcut: "s",
  },
  {
    key: "explorer",
    // Beside the Test Lab rather than under Inspect (#357): both pages make
    // calls, and the difference is only which ones — the Test Lab drives the
    // handful of flows Studio has forms for, the Explorer drives anything in
    // PayPal's published catalog. API Requests, one group down, is the
    // read-only log of what either one sent.
    label: "API Explorer",
    href: "/dashboard/explorer",
    group: "Build",
    // The first letter of the label's second word, and free: `r` is API
    // Requests, `o` is Overview, `p` is Payments and `l` is Sync History, so
    // `e` is the one letter of "Explorer" a reader would reach for anyway.
    shortcut: "e",
  },
  {
    key: "catalog",
    label: "Catalog",
    href: "/dashboard/catalog",
    group: "Build",
    shortcut: "a",
  },

  {
    key: "journeys",
    label: "Journeys",
    href: "/dashboard/journeys",
    group: "Inspect",
    shortcut: "j",
  },

  {
    key: "payments",
    label: "Payments",
    href: "/dashboard/payments",
    group: "Inspect",
    shortcut: "p",
  },
  {
    key: "subscriptions",
    label: "Subscriptions",
    href: "/dashboard/subscriptions",
    group: "Inspect",
    shortcut: "b",
  },
  {
    key: "customers",
    label: "Customers",
    href: "/dashboard/customers",
    group: "Inspect",
    shortcut: "u",
  },
  {
    key: "disputes",
    label: "Disputes",
    href: "/dashboard/disputes",
    group: "Inspect",
    shortcut: "d",
  },
  {
    key: "invoices",
    label: "Invoices",
    href: "/dashboard/invoices",
    group: "Inspect",
    shortcut: "i",
  },
  {
    key: "payouts",
    label: "Payouts",
    href: "/dashboard/payouts",
    group: "Inspect",
    // `p` is Payments and `o` is Overview, so Payouts takes the `y`.
    shortcut: "y",
  },
  {
    key: "webhooks",
    label: "Webhooks",
    href: "/dashboard/webhooks",
    group: "Inspect",
    shortcut: "w",
  },
  {
    key: "requests",
    label: "API Requests",
    href: "/dashboard/requests",
    group: "Inspect",
    shortcut: "r",
  },

  {
    key: "health",
    label: "Health",
    href: "/dashboard/health",
    group: "System",
    shortcut: "h",
  },
  {
    key: "logs",
    label: "Sync History",
    href: "/dashboard/logs",
    group: "System",
    shortcut: "l",
  },
  {
    key: "accounts",
    label: "Accounts",
    href: "/dashboard/accounts",
    group: "System",
    shortcut: "n",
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
 * A linear scan over thirteen items on one keystroke: a prebuilt map would be
 * a second copy of the same data for no measurable win, and this way a letter
 * added to `navItems` is live with no other edit.
 */
export function navItemForShortcut(letter: string): NavItem | undefined {
  return navItems.find((item) => item.shortcut === letter);
}
