import { type Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { SWITCH_PORT } from "./support/ports";

/**
 * The two error boundaries (#73 §2.5) — no spec triggered either, so neither
 * "it renders" nor "Try again recovers" was ever a claim about running code.
 *
 * Studio deliberately lets store errors throw instead of quietly substituting
 * sample data, which makes these boundaries the developer's actual failure
 * experience. The throw comes from the test-only routes gated in
 * lib/e2e-only.ts, armed per browser tab so `reset()` has something to recover
 * TO — see components/dev/throw-on-render.tsx.
 *
 * Each boundary is also put through axe here rather than in e2e/a11y.spec.ts.
 * That project's server does not set STUDIO_E2E, so these two routes 404
 * there and its route loop exempts them — this is the only place a boundary
 * is on screen at all, and a failure screen nobody can read is a bad day
 * made worse.
 */

/** Disarm the throw for this tab, so the next render succeeds. */
async function disarm(page: Page, label: string): Promise<void> {
  await page.evaluate(
    (key) => window.sessionStorage.setItem(key, "disarmed"),
    `studio-throw:${label}`,
  );
}

test.describe("Error boundaries", () => {
  test("the dashboard boundary renders, names the failure, and recovers", async ({
    page,
  }) => {
    await page.goto("/dashboard/studio-throw");

    const heading = page.getByRole("heading", {
      name: "Something went wrong loading this page",
    });
    const alert = page
      .getByRole("alert")
      .filter({ hasText: "Something went wrong loading this page" });
    await expect(heading).toBeVisible();
    await expect(alert).toBeVisible();
    await expect(heading).toBeFocused();
    // The boundary shows the error, and it is OUR error, not Next's screen.
    await expect(page.getByText(/Forced dashboard failure/)).toBeVisible();
    // It also has to keep the diagnosis it promises — the .studio/ hint.
    await expect(page.getByText(/events\.db/)).toBeVisible();

    // The dashboard chrome survives: this boundary is inside the layout, so a
    // page-level throw must not take the sidebar with it.
    await expect(
      page.getByRole("link", { name: "Overview" }).first(),
    ).toBeVisible();

    await expectNoSeriousA11yViolations(page, "the dashboard error boundary");

    await disarm(page, "dashboard");
    await page.getByRole("button", { name: "Try again" }).click();

    await expect(page.getByTestId("throw-recovered")).toBeVisible();
    await expect(heading).toHaveCount(0);
  });

  test("the root boundary renders outside the dashboard, and recovers", async ({
    page,
  }) => {
    await page.goto("/studio-throw");

    const heading = page.getByRole("heading", {
      name: "Studio hit an unexpected error",
    });
    const alert = page
      .getByRole("alert")
      .filter({ hasText: "Studio hit an unexpected error" });
    await expect(heading).toBeVisible();
    await expect(alert).toBeVisible();
    await expect(heading).toBeFocused();
    await expect(page.getByText(/Forced root failure/)).toBeVisible();

    await expectNoSeriousA11yViolations(page, "the root error boundary");

    await disarm(page, "root");
    await page.getByRole("button", { name: "Try again" }).click();

    await expect(page.getByTestId("throw-recovered")).toBeVisible();
    await expect(heading).toHaveCount(0);
  });

  test("the throw routes do not exist without STUDIO_E2E", async ({
    request,
  }) => {
    // Only the offline e2e server sets STUDIO_E2E=1 (playwright.config.ts).
    // On any other server the routes must be indistinguishable from absent —
    // otherwise this seam would be a way to crash somebody's Studio.
    const other = `http://localhost:${SWITCH_PORT}`;
    for (const path of ["/studio-throw", "/dashboard/studio-throw"]) {
      const res = await request.get(`${other}${path}`);
      expect(res.status()).toBe(404);
    }
  });
});
