import { test, expect } from "./support/coverage-fixture";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { focusByTab } from "./support/focus";
import { waitForSoftNavigation } from "./support/navigation";

/**
 * The Sandboxes page with no sandbox app stored (#1053): its one control has
 * to land on the Settings section that adds one.
 *
 * This server is offline with zero stored profiles (playwright.config.ts,
 * the "offline" server), which is exactly the state the empty state renders
 * in. The comparison itself rides the "sandbox" server in sandboxes.spec.ts.
 *
 * The link once pointed at an anchor no element carried. It opened the
 * Sandbox tab and scrolled to nothing, and no check noticed, because a
 * fragment that names no id is not an error anywhere. So the claim here is
 * that the fragment the link lands on names a rendered section, reached from
 * the keyboard alone. Every other Settings deep link in the source is held to
 * the section table in tests/unit/settings-deep-links.test.ts.
 */

test.describe("Sandboxes empty state", () => {
  test("lands on the add-sandbox section from the keyboard", async ({
    page,
  }) => {
    await page.goto("/dashboard/sandboxes");
    const main = page.getByRole("main");
    await expect(
      main.getByRole("heading", { name: "Add a sandbox to compare" }),
    ).toBeVisible();
    await expectNoSeriousA11yViolations(page, "/dashboard/sandboxes, empty");

    const link = main.getByRole("link", { name: "Add a sandbox", exact: true });
    await focusByTab(page, link);
    await expect(link).toBeFocused();
    await expect(link).toHaveCSS("outline-style", "solid");
    await page.keyboard.press("Enter");

    await waitForSoftNavigation(
      page,
      "/dashboard/settings?tab=sandbox#sandbox-profiles",
    );
    await expect(
      page.getByRole("tab", { name: "Sandbox", selected: true }),
    ).toBeVisible();

    // Read the fragment back from the URL just asserted, so the section
    // check below cannot drift from it.
    const anchor = new URL(page.url()).hash.slice(1);
    const section = page.locator(`[id="${anchor}"]`);
    await expect(section).toBeInViewport();
    await expect(
      section.getByRole("button", { name: "Add sandbox app" }),
    ).toBeVisible();
  });
});
