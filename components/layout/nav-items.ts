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

/**
 * Section order, top to bottom. Overview, Journeys and Activity sit above
 * all three.
 */
export const navGroups: readonly NavGroup[] = [
  "Build & test",
  "Resources",
  "Observe",
];

/**
 * The sections a developer can fold away (#1021), and the only ones that
 * start folded. Build & test stays open because it is the path a first-time
 * developer needs (Connect, then Test Lab); Resources and Observe are the
 * specialist pages that path leads to. Every page in a folded section stays
 * one action away through the command palette and its `g` shortcut, and the
 * rail opens a section by itself when the current page is inside it.
 */
export const collapsibleNavGroups = [
  "Resources",
  "Observe",
] as const satisfies readonly NavGroup[];

export type CollapsibleNavGroup = (typeof collapsibleNavGroups)[number];

export function isCollapsibleNavGroup(
  group: NavGroup,
): group is CollapsibleNavGroup {
  return (collapsibleNavGroups as readonly NavGroup[]).includes(group);
}

/**
 * The cookie that remembers which folded sections a developer opened. A
 * cookie rather than localStorage because the dashboard layout reads it on
 * the server (`cookies()` from next/headers), so the first paint already has
 * the developer's sections open instead of snapping open after hydration.
 * The browser writes it directly (`document.cookie`): a Server Action would
 * re-render the whole layout to store one preference.
 */
export const NAV_GROUPS_COOKIE = "paypal_emulator_nav_open";

/** One token per section, so the value carries no space or `&`. */
const NAV_GROUP_TOKEN: Record<CollapsibleNavGroup, string> = {
  Resources: "resources",
  Observe: "observe",
};

/**
 * The open sections a cookie value names. Anything unrecognized is dropped
 * rather than trusted: the value arrives from the browser, and a section
 * renamed or removed later must not keep a stale token alive.
 */
export function parseOpenNavGroups(
  value: string | undefined,
): CollapsibleNavGroup[] {
  if (!value) return [];
  const tokens = new Set(value.split(","));
  return collapsibleNavGroups.filter((group) =>
    tokens.has(NAV_GROUP_TOKEN[group]),
  );
}

/** The inverse of `parseOpenNavGroups`, in rail order. */
export function serializeOpenNavGroups(
  open: ReadonlySet<CollapsibleNavGroup>,
): string {
  return collapsibleNavGroups
    .filter((group) => open.has(group))
    .map((group) => NAV_GROUP_TOKEN[group])
    .join(",");
}

/**
 * Every dashboard page in the rail, in render order.
 *
 * Overview, Journeys and Activity are cross-product views and are always
 * shown: Activity was promoted out of Observe (#1021) because what just
 * happened is the question a developer asks most, and its unseen badge must
 * never sit inside a folded section. Build & test holds the surfaces that
 * configure or exercise an integration, Resources holds PayPal object
 * collections, and Observe holds the delivery, request and diagnostic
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
    key: "activity",
    label: "Activity",
    href: "/dashboard/activity",
    group: null,
    shortcut: "t",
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
    // Test Lab drives the flows PayPal Emulator has forms for; API Explorer drives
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

/** Match a page itself or a detail route below it, on a segment boundary. */
export function isNavItemActive(href: string, pathname: string): boolean {
  if (href === "/dashboard") return pathname === href;
  return pathname === href || pathname.startsWith(`${href}/`);
}

/**
 * The foldable section that owns the page at `pathname`, or `null` when the
 * page is a top-level row, sits in Build & test, or is not a nav page at all.
 * The rail opens this section on arrival, so the row it marks active is
 * never folded out of sight.
 */
export function collapsibleNavGroupFor(
  pathname: string,
): CollapsibleNavGroup | null {
  const group = navItems.find((item) =>
    isNavItemActive(item.href, pathname),
  )?.group;
  return group && isCollapsibleNavGroup(group) ? group : null;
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
