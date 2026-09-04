import { test, expect } from "./support/coverage-fixture";
import { SAMPLE_EVENTS } from "@/lib/sample-ids";
import type { Page } from "@playwright/test";

/**
 * Visual regression on the surfaces that are supposed to hold still (#73
 * Part 3): the landing page, the dashboard overview, the payments table, the
 * webhook payload drawer, the docs, and the Test Lab.
 *
 * Determinism comes from the server, not from tolerances. This project runs
 * against its own Studio (port BASE-12) with a FROZEN clock, so the seeded
 * dataset is written at one fixed instant and every date the dashboard
 * renders is the same string on every run — see e2e/support/frozen-clock.cjs
 * for why masking a timestamp cell cannot achieve that (a masked cell still
 * resizes its column, and everything to its right moves with it).
 *
 * Baselines are macOS PNGs: GitHub Actions is disabled for this repository,
 * so the suite runs on the maintainer's machine, and a screenshot compared
 * across platforms is comparing font rasterisers. CONTRIBUTING.md has the
 * command that regenerates them.
 *
 * What is deliberately NOT here: anything mid-animation or mid-fetch. Each
 * shot waits for the content it is about, and the toast host is empty on a
 * page nobody has acted on.
 */

// `colorScheme` and `reducedMotion` are pinned on the project itself
// (playwright.config.ts): they are what makes the render deterministic, so
// they belong beside the frozen clock rather than in one spec file.

/**
 * Wait for the page to be visually settled: fonts loaded (a fallback face
 * shifts every line of text) and no pending network.
 */
async function settled(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready);
}

test.describe("Visual regression", () => {
  test("the landing page", async ({ page }) => {
    await page.goto("/");
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "The local developer dashboard for your PayPal integration",
      }),
    ).toBeVisible();
    await settled(page);

    // The viewport, not the whole page. Below the fold this page mounts the
    // mode flow diagram — a client-only React Flow canvas (`ssr: false`)
    // that lays itself out after hydration, re-fits its viewport and, with
    // autoplay, cycles modes. Measured over three runs, a full-page shot of
    // it never produced two identical screenshots even with the canvas
    // masked, because its arrival also changes the page's height. So this
    // shot is the hero: the nav, the headline, the CTAs and the quick-start
    // block, which is the part of the landing page that is supposed to hold
    // still. The diagram's own behaviour is covered functionally by
    // e2e/landing.spec.ts, where an assertion can wait for it.
    await expect(page).toHaveScreenshot("landing.png");
  });

  test("the dashboard overview", async ({ page }) => {
    await page.goto("/dashboard");
    await expect(
      page.getByRole("main").getByRole("heading", { level: 1 }),
    ).toBeVisible();
    await settled(page);

    await expect(page).toHaveScreenshot("dashboard-overview.png", {
      fullPage: true,
    });
  });

  test("the payments table", async ({ page }) => {
    await page.goto("/dashboard/payments");
    const table = page.getByRole("table").first();
    await expect(table).toBeVisible();
    await settled(page);

    // The table alone, not the whole page: this shot is about the row layout,
    // the status chips and the money column.
    await expect(table).toHaveScreenshot("payments-table.png");
  });

  test("the webhook payload drawer", async ({ page }) => {
    await page.goto(
      `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`,
    );
    const drawer = page.getByRole("dialog", { name: /Webhook event/ });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText(SAMPLE_EVENTS.captureCompleted);
    await settled(page);

    await expect(drawer).toHaveScreenshot("webhook-drawer.png");
  });

  test("the docs", async ({ page }) => {
    await page.goto("/docs");
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    await settled(page);

    await expect(page).toHaveScreenshot("docs.png", { fullPage: true });
  });

  test("the Test Lab", async ({ page }) => {
    await page.goto("/dashboard/sandbox");
    await expect(
      page.getByRole("main").getByRole("heading", { level: 1 }),
    ).toHaveText("Test Lab");
    await settled(page);

    // The target card prints the emulator's own URL, port included, and the
    // port is E2E_PORT-derived — so a baseline taken on one port fails on
    // another by exactly the digits that differ. Mask that one <code>: it is
    // monospace, so the mask covers the same box whatever the digits are and
    // nothing to its right moves.
    await expect(page).toHaveScreenshot("test-lab.png", {
      fullPage: true,
      mask: [page.locator("code", { hasText: "/api/mock" })],
    });
  });
});
