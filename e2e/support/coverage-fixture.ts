import { test as base, expect } from "@playwright/test";
import { CoverageReport } from "monocart-coverage-reports";
import coverageOptions from "../../mcr.config.mjs";

/**
 * The `test` every e2e spec imports. It collects client-side V8 coverage, so
 * the browser half of the suite reaches the merged report (#73 §1.2, #93).
 *
 * The server half is measured out-of-band via NODE_V8_COVERAGE on each Next
 * webServer (playwright.config.ts). This fixture adds the browser half: it
 * starts JS coverage before the test navigates and, when the page is torn down,
 * hands the result to monocart, which caches it on disk under coverage/e2e/.cache.
 * The report is generated later by scripts/coverage-e2e.mjs, once Playwright has
 * SIGTERM'd the servers and their dumps have flushed — generating here would
 * miss the server data entirely.
 *
 * It overrides the `page` fixture rather than adding an `auto` one that
 * requests `page`. An auto fixture would force a browser page into existence
 * for every test, including the API-only specs (authorize, emulator-api, the
 * webhook-route specs) that never open one. Overriding `page` instead keeps
 * Playwright's laziness: coverage starts exactly when a test asks for a page,
 * and costs the API specs nothing.
 *
 * Off unless COVERAGE=1, so the normal `npm test` run pays nothing.
 */
const collecting = process.env.COVERAGE === "1";

export const test = base.extend({
  // Playwright's second argument is conventionally called `use`; named
  // `provide` here because eslint-plugin-react-hooks reads any `use*(…)` call
  // inside a function called `page` as a React hook in a non-component.
  page: async ({ page, browserName }, provide) => {
    const on =
      collecting &&
      browserName === "chromium" &&
      typeof page.coverage?.startJSCoverage === "function";

    if (on) {
      // resetOnNavigation:false so coverage accumulates across the test's
      // navigations instead of being wiped on each goto.
      await page.coverage.startJSCoverage({ resetOnNavigation: false });
    }

    await provide(page);

    if (on) {
      const entries = await page.coverage.stopJSCoverage();
      // Every instance shares the same outputDir, so add() appends to one
      // on-disk cache that coverage-e2e.mjs reads at generate() time.
      await new CoverageReport(coverageOptions).add(entries);
    }
  },
});

export { expect };
