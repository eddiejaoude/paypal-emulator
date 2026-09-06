import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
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
 * command that regenerates them. On a machine with no baselines for its own
 * platform the guard below refuses to run rather than manufacture them.
 *
 * What is deliberately NOT here: anything mid-animation or mid-fetch. Each
 * shot waits for the content it is about, and the toast host is empty on a
 * page nobody has acted on.
 */

// `colorScheme` and `reducedMotion` are pinned on the project itself
// (playwright.config.ts) rather than in this file, beside the frozen clock,
// at DIFFERENT depths — `colorScheme` under `use`, `reducedMotion` under
// `use.contextOptions`, which is the only place @playwright/test 1.62 reads
// it from. Neither is what holds these six shots still: `toHaveScreenshot`
// defaults to `animations: "disabled"`, so the matcher has already dealt
// with every CSS animation in frame before it compares a byte. Measured —
// these baselines were taken under the flat spelling, i.e. with the
// preference never applied, and they are byte-identical with it applied.
//
// "Dealt with" is not "left alone", and that is why the preference matters:
// the matcher FINISHES finite animations, which fires their `animationend`,
// which is what drives the landing diagram's mode cycle. See the config for
// the measurement. The first test below is what stops the option being
// re-tidied away (#216).

/** Where Playwright looks for this file's baselines. */
const SNAPSHOT_DIR = join(__dirname, "visual.spec.ts-snapshots");

/**
 * The platform whose baselines are required. `process.platform` in every real
 * run; the env var is a one-line TEST SEAM so the guard itself can be
 * exercised on this Mac (there is no Linux host to try it on) — nothing in the
 * app reads it, and setting it cannot make a comparison pass.
 */
const PLATFORM = process.env.STUDIO_E2E_VISUAL_PLATFORM || process.platform;

/**
 * Whether any `*-visual-<platform>.png` baseline is committed. `-visual-` is
 * the project name Playwright puts in the default snapshot path, and this spec
 * only runs under that project.
 */
const HAS_BASELINES =
  existsSync(SNAPSHOT_DIR) &&
  readdirSync(SNAPSHOT_DIR).some((f) => f.endsWith(`-visual-${PLATFORM}.png`));

/**
 * On CI with no baselines for the runner's platform every screenshot
 * assertion WRITES its expectation to disk and fails: six failures that read
 * like a visual regression, and one Playwright release away from passing on a
 * retry against the file the first attempt just wrote (#175). The project
 * pins `retries: 0` so a comparison is never re-asked; this skip is the other
 * half, so such a platform reports "skipped, and here is why" rather than
 * either outcome.
 *
 * Locally (no CI) the miss is left to fail loudly: that is a machine where
 * the baselines can actually be generated, and the failure names the command.
 */
const SKIP_REASON =
  `visual: no *-visual-${PLATFORM}.png baselines are committed in ` +
  `e2e/visual.spec.ts-snapshots — skipping the visual project on CI rather ` +
  `than comparing each screenshot against one this run wrote itself (#175). ` +
  `Take baselines on ${PLATFORM} (CONTRIBUTING.md) to enable it.`;

if (process.env.CI && !HAS_BASELINES) {
  // The reason belongs in the run log as well as the report: a skipped project
  // is invisible in a CI summary that only counts failures.
  console.log(SKIP_REASON);
}

test.skip(!!process.env.CI && !HAS_BASELINES, SKIP_REASON);

/**
 * Wait for the page to be visually settled: fonts loaded (a fallback face
 * shifts every line of text) and no pending network.
 */
async function settled(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready);
}

/** Whether this page's context asked the CSS engine for reduced motion. */
function prefersReducedMotion(page: Page): Promise<boolean> {
  return page.evaluate(
    () => matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
}

test.describe("Visual regression", () => {
  // The one project option no screenshot can vouch for: whether the context
  // actually asked for reduced motion. It is a browser CONTEXT option, so in
  // @playwright/test 1.62 it lives under `use.contextOptions`. Spelled
  // directly under `use` it is dropped on the floor, and the `satisfies
  // PlaywrightTestProject["use"]` now on that literal is what makes the
  // wrong spelling a compile error rather than a silent no-op. This test
  // covers what the type cannot: whether Playwright DELIVERED the option to
  // the context. Nothing else in this file can see it — the six shots look
  // identical either way, which is exactly why the config was wrong for so
  // long (#216).
  test("the project runs with prefers-reduced-motion: reduce", async ({
    page,
    browser,
  }) => {
    // The controls run FIRST, and the order is the point: once both have
    // held, a failure on the project's own page can only mean `use` did not
    // carry the option — not that the query is broken, not that this
    // Chromium build ignores the preference.
    //
    // Each control passes `reducedMotion` EXPLICITLY, and that is not
    // incidental. Measured: a context that OMITS the key inherits this
    // project's `reduce` and answers true, so `browser.newContext()` is not
    // the clean slate it looks like — only a key that is actually present
    // overrides. Spelling "no-preference" out keeps the negative case a real
    // negative instead of a lucky one.
    for (const [reducedMotion, expected] of [
      ["no-preference", false],
      ["reduce", true],
    ] as const) {
      const control = await browser.newContext({ reducedMotion });
      try {
        expect(await prefersReducedMotion(await control.newPage())).toBe(
          expected,
        );
      } finally {
        await control.close();
      }
    }

    await page.goto("/");
    expect(await prefersReducedMotion(page)).toBe(true);
  });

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
