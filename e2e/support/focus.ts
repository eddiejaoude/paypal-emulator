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
