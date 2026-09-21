import type { Locator, Page } from "@playwright/test";

export async function focusByTab(
  page: Page,
  target: Locator,
  maxTabs = 100,
): Promise<void> {
  for (let tabs = 0; tabs < maxTabs; tabs += 1) {
    if (await target.evaluate((node) => node === document.activeElement))
      return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`Target did not receive focus after ${maxTabs} Tab presses`);
}
