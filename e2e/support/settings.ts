import type { Page } from "@playwright/test";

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
 * PayPal Emulator can prefix its origin (`${REPLAY_URL}${settingsUrl("testing")}`).
 */
export function settingsUrl(tab: SettingsTabId): string {
  return `/dashboard/settings?tab=${tab}`;
}

/**
 * Set global chaos (#40) through its own form on the Testing tab. It fills
 * the three knobs that can turn chaos on (latency, error rate and 429 rate)
 * and puts any the caller does not name back at 0, so `setChaos(page, {})`
 * turns chaos off. Retry-After is never filled: its floor is 1, and
 * `chaosEnabled` (lib/chaos.ts) ignores `retryAfterSeconds`, so it cannot
 * keep chaos on. Shared by e2e/settings.spec.ts and e2e/settings-tabs.spec.ts.
 *
 * Idempotent on purpose. Chaos is stored by the PayPal Emulator, which outlives the
 * test and is shared with the rest of the suite, and a test that timed out
 * can fail its own cleanup on a page already torn down. So a retry can start
 * with chaos already at the values it wants, and an unconditional click on
 * Apply would hang on a disabled button (#1057).
 */
export async function setChaos(
  page: Page,
  values: { latency?: number; errors?: number; throttle?: number },
) {
  await page.goto(settingsUrl("testing"));
  await page.getByLabel("Added latency").fill(String(values.latency ?? 0));
  await page.getByLabel("Error rate").fill(String(values.errors ?? 0));
  await page.getByLabel("429 rate").fill(String(values.throttle ?? 0));
  // Apply is disabled when nothing changed — filling the values that are
  // already stored is a no-op, and clicking a disabled button would hang.
  const apply = page.getByRole("button", { name: "Apply chaos" });
  if (await apply.isEnabled()) await apply.click();
}
