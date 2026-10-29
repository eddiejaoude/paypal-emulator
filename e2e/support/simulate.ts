import { expect, type Locator } from "@playwright/test";

/**
 * The Subscriptions table's time-travel simulations live behind a "Simulate ▾"
 * menu button, so a spec that wants "Renew now" has to open the menu first.
 * Shared by every spec that drives them.
 */

/**
 * Open a subscriber row's Simulate menu and return it.
 *
 * A click that lands before hydration is swallowed, so the open is retried
 * until the menu is actually there — re-clicking a closed trigger is the only
 * thing this can do, since the retry runs only when the menu is absent.
 */
export async function openSimulateMenu(row: Locator): Promise<Locator> {
  const menu = row.getByRole("menu", { name: "Simulate" });
  await expect(async () => {
    // Exact: a row billed past today also carries a "Simulated to …" chip,
    // whose name starts with the same word.
    await row.getByRole("button", { name: "Simulate", exact: true }).click();
    await expect(menu).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  return menu;
}

/**
 * Open the Simulate menu and run one of its items.
 *
 * Resolves at the click, not when the item's Server Action settles. A caller
 * that leaves the page next must first wait on the row's new state or on the
 * `Action updates` toast, or the navigation can abandon the action (#1094).
 */
export async function simulate(row: Locator, item: string): Promise<void> {
  const menu = await openSimulateMenu(row);
  await menu.getByRole("menuitem", { name: item, exact: true }).click();
}
