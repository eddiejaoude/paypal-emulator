/**
 * Which Settings tab a spec is about.
 *
 * The Settings page groups its ten sections into four tabs and puts the
 * selection in the URL (`?tab=`, see app/dashboard/settings/tabs.ts), so a
 * spec that navigates to `/dashboard/settings` and then clicks "Preview
 * bundle" is asking for a section that is not mounted. Every such navigation
 * names its tab through `settingsUrl()` instead, which also makes the spec
 * say which part of Settings it covers.
 *
 * The ids are RETYPED here rather than imported from the app: they are public
 * URL surface — bookmarks, the header's chaos chip, the docs — and a test
 * that imported them would keep passing through a rename that broke every one
 * of those. The labels are here for the same reason, and
 * e2e/settings-tabs.spec.ts asserts the page really renders this list.
 */

export const SETTINGS_TABS = [
  { id: "sandbox", label: "Sandbox" },
  { id: "webhooks", label: "Webhooks & sync" },
  { id: "testing", label: "Testing" },
  { id: "maintenance", label: "Maintenance" },
] as const;

export type SettingsTabId = (typeof SETTINGS_TABS)[number]["id"];

/** Where a bare `/dashboard/settings` lands. */
export const DEFAULT_SETTINGS_TAB: SettingsTabId = "sandbox";

/**
 * The Settings URL showing `tab`, as a path — so a spec driving a second
 * Studio can prefix its origin (`${REPLAY_URL}${settingsUrl("testing")}`).
 */
export function settingsUrl(tab: SettingsTabId): string {
  return `/dashboard/settings?tab=${tab}`;
}
