/**
 * The Settings page's tab groups, and the lookups that make `?tab=` the
 * only thing that decides which one is showing (#274).
 *
 * Ten sections stacked into two columns put 3157px of content in the 40%-wide
 * column and 417px in the 60% one, so the page scrolled for eight screens and
 * scrolled worst where it was narrowest. Grouped by the question a developer
 * is asking, each tab is about one viewport tall.
 *
 * The selection lives in the URL rather than in client state because every
 * one of these has to keep working: a linkable tab, a refresh, the
 * revalidation a Server Action on any of these sections triggers, the back
 * button, and the ~20 e2e specs that navigate straight to a section.
 */

export type SettingsTabId = "sandbox" | "webhooks" | "testing" | "maintenance";

/** Tab order, left to right. These ids are public URL surface. */
export const SETTINGS_TABS = [
  { id: "sandbox", label: "Sandbox" },
  { id: "webhooks", label: "Webhooks & sync" },
  { id: "testing", label: "Testing" },
  { id: "maintenance", label: "Maintenance" },
] as const satisfies readonly { id: SettingsTabId; label: string }[];

/** Where a bare `/dashboard/settings` lands. */
export const DEFAULT_SETTINGS_TAB: SettingsTabId = "sandbox";

/**
 * A tab's label — for a UI that names the tab a section lives on (the ⌘K
 * palette does, since a section's row has to say where activating it lands).
 */
export function settingsTabLabel(id: SettingsTabId): string {
  // `find` cannot miss: the `satisfies` on SETTINGS_TABS makes a missing id a
  // compile error, and the fallback keeps this total without a cast.
  return SETTINGS_TABS.find((t) => t.id === id)?.label ?? id;
}

/**
 * What `?tab=` chose, and whether it chose anything.
 *
 * Two answers because the page needs both: which panel to mount, and whether
 * the URL's own `#anchor` still gets a say. A value that matched no tab chose
 * nothing — `?tab=nonsense#chaos` used to land on Sandbox with Chaos mounted
 * nowhere, because "the user decided" was read off the parameter merely being
 * present.
 */
export interface SettingsTabChoice {
  /** The tab to mount. */
  tab: SettingsTabId;
  /** Whether `?tab=` named a real tab, so an `#anchor` must not override it. */
  chosen: boolean;
}

/**
 * `?tab=` value -> tab, falling back to "sandbox" for absent/unknown.
 *
 * A hand-typed or stale tab name resolves rather than throwing: a 404 or an
 * empty page for `?tab=webhook` would be a worse answer than the default
 * one, and `?tab=a&tab=b` is a shape Next hands over as an array, not a
 * reason to fail.
 */
export function resolveSettingsTab(
  raw: string | string[] | undefined,
): SettingsTabChoice {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const match = SETTINGS_TABS.find((t) => t.id === value);
  return match
    ? { tab: match.id, chosen: true }
    : { tab: DEFAULT_SETTINGS_TAB, chosen: false };
}

/**
 * Every `<h2>` section on the page: the anchor it carries, the tab that
 * mounts it, and the words a developer would type looking for it.
 *
 * One table, three jobs. It sends `#chaos` to the tab that owns Chaos (the
 * hash never reaches the server, so a bookmark of
 * `/dashboard/settings#chaos` would otherwise resolve to the default tab and
 * hide the section it named); it gives every section a deep link, not just
 * the one the header chip happened to need; and it is what the ⌘K palette
 * lists, because tabs mount ONE panel — "Reset all data", "Chaos" and
 * "Cassette" are not in the page's text on the default tab, so find-in-page
 * cannot reach them and the palette has to.
 *
 * `keywords` is what the developer types, not what the heading says: nobody
 * searches for "Danger zone" when they want to wipe the database.
 */
export interface SettingsSection {
  /** The `id` on the `<section>`. Public URL surface, like the tab ids. */
  anchor: string;
  /** The tab whose panel mounts it. */
  tab: SettingsTabId;
  /** Its heading, so a palette row reads as the section does. */
  label: string;
  /** Extra search terms, space separated. */
  keywords: string;
}

export const SETTINGS_SECTIONS = [
  {
    anchor: "sandbox-profiles",
    tab: "sandbox",
    label: "Sandbox profiles",
    keywords: "credentials client id secret token inspector switch app",
  },
  {
    anchor: "credential-check",
    tab: "sandbox",
    label: "The same call, by hand",
    keywords: "curl token oauth test credentials 401 invalid_client",
  },
  {
    anchor: "webhook-proxy",
    tab: "webhooks",
    label: "Webhook proxy",
    keywords: "forward receive deliver retry endpoint handler",
  },
  {
    anchor: "forward-target",
    tab: "webhooks",
    label: "Forward target",
    keywords:
      "PAYPAL_EMULATOR_FORWARD_URL forward url target handler localhost deliver",
  },
  {
    anchor: "sync-configuration",
    tab: "webhooks",
    label: "Sync configuration",
    keywords: "sync window days fetch sample data",
  },
  {
    anchor: "cassettes",
    tab: "testing",
    label: "Cassette record & replay",
    keywords: "cassette record replay strict offline deterministic",
  },
  {
    anchor: "chaos",
    tab: "testing",
    label: "Chaos",
    keywords: "failure latency errors throttling 429 500 simulate",
  },
  {
    anchor: "diagnostic-bundle",
    tab: "maintenance",
    label: "Diagnostic bundle",
    keywords: "support snapshot export json health checks",
  },
  {
    anchor: "danger-zone",
    tab: "maintenance",
    label: "Danger zone",
    keywords: "reset all data wipe delete destructive database",
  },
  {
    anchor: "resources",
    tab: "maintenance",
    label: "Resources",
    keywords: "docs links paypal developer dashboard reference api",
  },
] as const satisfies readonly SettingsSection[];

/**
 * The tab that mounts `#anchor`, or undefined if no section claims it.
 *
 * The result is checked against `SETTINGS_TABS` rather than returned as the
 * table stated it: this feeds `router.replace`, and anything that is not a
 * real tab id would be written into the address bar. That is not theoretical
 * — the lookup used to be `SECTION_TAB[anchor]` on a plain object, so
 * `#constructor` answered with `Object.prototype.constructor` and the URL
 * became `?tab=function Object() { [native code] }`; `#__proto__` became
 * `?tab=[object Object]`. Validating the answer also catches a typo in the
 * table above, which `Object.hasOwn` would happily pass through.
 *
 * The caller compares a RAW fragment. Decoding it first threw `URIError` on
 * `#%`, and inside an effect that throw reaches app/dashboard/error.tsx —
 * the resolver must never be the reason this page fails to render, and the
 * anchors are ASCII ids, so there is nothing to decode.
 */
export function tabForAnchor(anchor: string): SettingsTabId | undefined {
  const section = SETTINGS_SECTIONS.find((s) => s.anchor === anchor);
  return SETTINGS_TABS.find((t) => t.id === section?.tab)?.id;
}
