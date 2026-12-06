import type { Page } from "@playwright/test";

/**
 * Wait for the page to be visually settled: fonts loaded (a fallback face
 * shifts every line of text), no pending network, and the navigation rail's
 * health verdict arrived where there is a rail.
 *
 * The health chip is the one piece of the shell that lands AFTER the load
 * event: #454 serves it from its own uncached endpoint and fetches it once
 * the shell has painted, deliberately, so the emulator and PayPal probes
 * stay off the layout's blocking path. `networkidle` does not cover a
 * request that has not started yet, and the chip's arrival makes the Health
 * row one pixel taller, so a full-page shot taken before it is a different
 * IMAGE from one taken after: 1280x900 against 1280x901, which fails as a
 * size mismatch rather than as a pixel diff. Waiting for the verdict rather
 * than for `Checking` is the point, since the loading chip is the narrower
 * of the two states.
 *
 * Keyed on the Health ROW, not on the rail: the docs have an `aside nav` of
 * their own, so waiting wherever one exists made the docs shot wait thirty
 * seconds for a chip that page never renders.
 */
export async function settled(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready);
  const healthRow = page
    .locator("aside nav")
    .getByRole("link", { name: /^Health/ });
  if ((await healthRow.count()) > 0) {
    await healthRow
      .getByText(/^(?:Unknown|\d+ (?:pass|warn|fail))$/)
      .waitFor({ state: "visible" });
  }
}
