import { expect, type Locator } from "@playwright/test";
import type { CollapsibleNavGroup } from "@/components/layout/nav-items";
import { waitForShellHydrated } from "./navigation";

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
  // The rail hydrates in the same commit as the header.
  await waitForShellHydrated(scope.page());
  const heading = scope.getByRole("button", { name: new RegExp(`^${group}`) });
  await expect(heading).toHaveAttribute("aria-expanded", "false");
  await heading.click();
  await expect(heading).toHaveAttribute("aria-expanded", "true");
}
