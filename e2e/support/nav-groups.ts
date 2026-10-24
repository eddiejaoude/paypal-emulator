import { expect, type Locator, type Page } from "@playwright/test";
import type { CollapsibleNavGroup } from "@/components/layout/nav-items";

/**
 * Resolves once the dashboard shell has hydrated, so a click or key on a
 * rail section heading reaches its handler rather than server-rendered
 * markup with none. `data-hydrated` on the header's search trigger is the
 * shell's own report of that (#121, #135), the gate e2e/search.spec.ts and
 * e2e/payment-actions.spec.ts already wait on; the rail hydrates in the same
 * commit as the header.
 */
export async function waitForRailHydrated(page: Page): Promise<void> {
  await expect(page.getByRole("button", { name: /Search/ })).toHaveAttribute(
    "data-hydrated",
    "true",
  );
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
