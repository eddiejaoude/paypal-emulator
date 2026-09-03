import { test as base, expect } from "@playwright/test";
import { CoverageReport } from "monocart-coverage-reports";
import coverageOptions from "../../mcr.config.mjs";

/**
 * Shared `test` that collects client-side V8 coverage, adopted by the specs
 * that drive the browser (dashboard, payments) — see #73 §1.2.
 *
 * The server half is measured out-of-band via NODE_V8_COVERAGE on each Next
 * webServer (playwright.config.ts). This fixture adds the browser half: it
 * starts JS coverage before the test navigates and, on teardown, hands the
 * result to monocart, which caches it on disk under coverage/e2e/.cache. The
 * report is generated later by scripts/coverage-e2e.mjs, once Playwright has
 * SIGTERM'd the servers and their dumps have flushed — generating here would
 * miss the server data entirely.
 *
 * Off unless COVERAGE=1, so the normal `npm test` run pays nothing.
 */
const collecting = process.env.COVERAGE === "1";

export const test = base.extend<{ autoCoverage: void }>({
  autoCoverage: [
    async ({ page, browserName }, use) => {
      const on =
        collecting &&
        browserName === "chromium" &&
        typeof page.coverage?.startJSCoverage === "function";

      if (on) {
        // resetOnNavigation:false so coverage accumulates across the test's
        // navigations instead of being wiped on each goto.
        await page.coverage.startJSCoverage({ resetOnNavigation: false });
      }

      await use();

      if (on) {
        const entries = await page.coverage.stopJSCoverage();
        // Every instance shares the same outputDir, so add() appends to one
        // on-disk cache that coverage-e2e.mjs reads at generate() time.
        await new CoverageReport(coverageOptions).add(entries);
      }
    },
    { auto: true },
  ],
});

export { expect };
