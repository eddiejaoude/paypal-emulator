/**
 * The Settings page's tab groups, and the two lookups that make `?tab=` the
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
 * `?tab=` value -> tab, falling back to "sandbox" for absent/unknown.
 *
 * A hand-typed or stale tab name resolves rather than throwing: a 404 or an
 * empty page for `?tab=webhook` would be a worse answer than the default
 * one, and `?tab=a&tab=b` is a shape Next hands over as an array, not a
 * reason to fail.
 */
export function resolveSettingsTab(
  raw: string | string[] | undefined,
): SettingsTabId {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const match = SETTINGS_TABS.find((t) => t.id === value);
  return match ? match.id : DEFAULT_SETTINGS_TAB;
}

/**
 * Which tab owns a section anchor, so `#chaos` still selects "testing".
 *
 * The hash never reaches the server, so a bookmark of
 * `/dashboard/settings#chaos` would otherwise resolve to the default tab and
 * hide the section it named. Keyed by anchor id so the next section to grow
 * a deep link needs one entry here and nothing else.
 */
export const SECTION_TAB: Readonly<Record<string, SettingsTabId>> = {
  chaos: "testing",
};
