import type { Locator, Page } from "@playwright/test";

export async function focusByTab(page: Page, target: Locator): Promise<void> {
  const focusableCount = await page
    .locator(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )
    .count();
  for (let tabs = 0; tabs <= focusableCount; tabs += 1) {
    if (await target.evaluate((node) => node === document.activeElement))
      return;
    await page.keyboard.press("Tab");
  }
  throw new Error(
    `Target did not receive focus after traversing ${focusableCount} focusable elements`,
  );
}

/** Tab presses `tabStops` allows before it calls the walk a focus trap. */
const MAX_TAB_STOPS = 40;

/**
 * A keyboard-only walk: focus `start`, then press Tab until focus leaves
 * `container`, and return what each stop gives a reader, in order. A stop
 * with nothing to read comes back as "". Throws when focus is still inside
 * `container` after MAX_TAB_STOPS presses, so a focus trap fails the walk
 * rather than passing as a run of readable stops.
 */
export async function tabStops(
  page: Page,
  container: Locator,
  start: Locator,
): Promise<string[]> {
  await start.focus();
  if (!(await start.evaluate((node) => node === document.activeElement))) {
    throw new Error("tabStops: the start element did not take focus");
  }
  const stops: string[] = [];
  for (let press = 0; press < MAX_TAB_STOPS; press += 1) {
    await page.keyboard.press("Tab");
    const inside = await container.evaluate((node) =>
      node.contains(document.activeElement),
    );
    if (!inside) return stops;
    stops.push(
      await page.evaluate(() => {
        const focused = document.activeElement;
        if (!focused) return "";
        return (
          focused.getAttribute("aria-label")?.trim() ||
          focused.textContent?.trim() ||
          focused.getAttribute("title")?.trim() ||
          ""
        );
      }),
    );
  }
  throw new Error(
    `Focus was still inside the container after ${MAX_TAB_STOPS} Tab presses: ${JSON.stringify(stops)}`,
  );
}
