import { expect, type Locator, type Page } from "@playwright/test";
import {
  NAV_GROUPS_COOKIE,
  type CollapsibleNavGroup,
} from "@/components/layout/nav-items";

/**
 * Resolves once the rail has hydrated, so a click or key on a section
 * heading reaches its handler rather than server-rendered markup with none.
 * The observable signal is the fold cookie: the rail writes it from an
 * effect on mount (components/layout/sidebar.tsx), and a fresh Playwright
 * context starts without it.
 */
export async function waitForRailHydrated(page: Page): Promise<void> {
  await expect
    .poll(async () =>
      (await page.context().cookies()).some(
        (c) => c.name === NAV_GROUPS_COOKIE,
      ),
    )
    .toBe(true);
}

/**
 * Open a folded rail section (#1021) by its heading, the way a developer
 * does, inside `scope`: the desktop `aside` or the phone drawer. Every
 * Playwright test starts with a fresh cookie jar, so Resources and Observe
 * start folded unless the test landed on a page inside one.
 *
 * The heading's accessible name starts with the section name and may carry
 * the counts it repeats while folded ("Observe . API Requests 3 new"), so
 * it is matched on its start.
 */
export async function unfoldNavGroup(
  scope: Locator,
  group: CollapsibleNavGroup,
): Promise<void> {
  await waitForRailHydrated(scope.page());
  const heading = scope.getByRole("button", { name: new RegExp(`^${group}`) });
  await expect(heading).toHaveAttribute("aria-expanded", "false");
  await heading.click();
  await expect(heading).toHaveAttribute("aria-expanded", "true");
}
