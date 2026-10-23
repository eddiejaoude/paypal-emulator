import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as base, expect } from "@playwright/test";
import { CoverageReport } from "monocart-coverage-reports";
import coverageOptions from "../../mcr.config.mjs";
import {
  diskPathFor,
  mergeV8Coverage,
  readIfExists,
} from "../../scripts/coverage-common.mjs";
import type { V8Entry } from "../../scripts/coverage-common.mjs";
import type {
  LedgerOutcome,
  LedgerRecord,
} from "../../scripts/coverage-e2e.mjs";
import { E2E_BROWSER_LEDGER_DIR } from "./data-dirs.mjs";
import { EVIDENCE_NOW, PR_EVIDENCE } from "./pr-evidence";
import { settleWithin } from "./settle-within";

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

/**
 * Chromium reports precise coverage only for scripts that are still ALIVE, so
 * replacing the document throws away everything the previous one executed:
 * a spec that clicks and then navigates reads as though the click never
 * happened, and the new document's fresh copy of the same chunk reports those
 * functions as never run. `resetOnNavigation: false` does not help — it keeps
 * entries, not the dead document's counts (#115).
 *
 * So take a snapshot BEFORE the document goes: `Profiler.takePreciseCoverage`
 * hands back the counts so far and resets the isolate's counters, which makes
 * every later snapshot — including Playwright's own stopJSCoverage at teardown
 * — a delta, and their sum the truth (mergeV8Coverage).
 *
 * Why here and not on a CDP navigation event: `Page.frameRequestedNavigation`
 * does fire before the swap, but nothing waits for the flush it triggers, and
 * measured against a real navigation the snapshot comes back after the context
 * is already gone — empty. Holding the document request open instead
 * (`Fetch.enable` on Document requests) deadlocks: the paused navigation
 * blocks the very `Profiler.takePreciseCoverage` that is meant to release it.
 * Flushing on the way INTO a navigation the test asks for is the one ordering
 * that needs no race to go our way, and it needs no spec changes.
 * The five Page methods that replace the document are wrapped below; every
 * other navigation in this app is the Next router moving within one document,
 * which keeps its scripts and needs no flush.
 */

/**
 * How long teardown waits for the page to hand over its final coverage
 * (#1074). A healthy stopJSCoverage plus the add() below takes tens of
 * milliseconds, even on a loaded machine. The cap exists for the page that
 * has stopped answering CDP altogether: the gate's failure had a keypress
 * that never returned for 29s and then a stopJSCoverage that never returned
 * in teardown's own fresh 30s slot (Playwright 1.64 gives test-fixture
 * teardown a new slot, so the body had not used it up). Waiting that whole
 * slot saved nothing: it lost the snapshots already taken and stacked a
 * second "Tearing down \"page\"" failure on top of the body's real one.
 * 10s is far above a healthy stop and leaves most of the slot for add().
 * The same page does not answer a session detach either, so teardown skips
 * it and lets the context close take the session.
 */
const STOP_COVERAGE_TIMEOUT_MS = 10_000;

export const test = base.extend({
  // Playwright's second argument is conventionally called `use`; named
  // `provide` here because eslint-plugin-react-hooks reads any `use*(…)` call
  // inside a function called `page` as a React hook in a non-component.
  page: async ({ page, browserName }, provide, testInfo) => {
    // PW_PR_EVIDENCE=1: the browser half of the evidence clock, the same
    // instant the servers are frozen at (e2e/support/pr-evidence.ts, #498).
    // Here because there is no `use.clock` in @playwright/test 1.63 and this
    // is the one fixture every spec takes its `page` from. setFixedTime, not
    // install: it holds Date fixed and leaves timers running, the reasoning
    // e2e/visual.spec.ts records beside its own pin. Before any navigation,
    // so the first hydrated render already sees it; a spec's own
    // setFixedTime afterwards still wins (e2e/visual.spec.ts does).
    if (PR_EVIDENCE) await page.clock.setFixedTime(EVIDENCE_NOW);

    const on =
      collecting &&
      browserName === "chromium" &&
      typeof page.coverage?.startJSCoverage === "function";

    if (!on) {
      await provide(page);
      return;
    }

    // resetOnNavigation:false so coverage accumulates across the test's
    // navigations instead of being wiped on each goto.
    await page.coverage.startJSCoverage({ resetOnNavigation: false });

    // Playwright's own coverage session can't be asked for an interim
    // snapshot, so the flush rides a second CDP session on the same target.
    // Both watch one set of isolate-wide counters.
    const session = await page.context().newCDPSession(page);
    await session.send("Profiler.enable");
    await session.send("Profiler.startPreciseCoverage", {
      callCount: true,
      detailed: true,
    });

    // The page's line in the ledger scripts/coverage-e2e.mjs checks before it
    // generates anything (#1007). Written now, while nothing can have gone
    // wrong yet, so a teardown that never finishes leaves a record that says
    // so instead of leaving nothing.
    mkdirSync(E2E_BROWSER_LEDGER_DIR, { recursive: true });
    const ledgerFile = path.join(
      E2E_BROWSER_LEDGER_DIR,
      `${randomUUID()}.json`,
    );
    // One record per attempt. The project tells apart a spec several
    // projects run, and the retry lets the report step see that an attempt
    // whose teardown never finished was measured again by a later one.
    const attempt = {
      test: testInfo.titlePath.join(" › "),
      project: testInfo.project.name,
      retry: testInfo.retry,
    };
    const lostFlushes: string[] = [];
    let outcome: LedgerOutcome = { status: "started" };
    const writeLedger = () => {
      const record: LedgerRecord = { ...attempt, lostFlushes, ...outcome };
      writeFileSync(ledgerFile, JSON.stringify(record));
    };
    writeLedger();

    const snapshots: V8Entry[][] = [];
    const flush = async () => {
      try {
        const { result } = await session.send("Profiler.takePreciseCoverage");
        snapshots.push(result);
      } catch (error) {
        // A coverage detail must never fail somebody's test, so the test goes
        // on; the ledger is what makes the loss loud, by failing the report
        // step that would otherwise measure a page short of what it ran.
        lostFlushes.push(
          error instanceof Error ? error.message : String(error),
        );
        writeLedger();
      }
    };

    const flushFirst =
      <A extends unknown[], R>(navigate: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        await flush();
        return navigate(...args);
      };
    // Own properties shadowing the prototype's: the specs call these, and
    // Playwright's internals don't.
    page.goto = flushFirst(page.goto.bind(page));
    page.reload = flushFirst(page.reload.bind(page));
    page.goBack = flushFirst(page.goBack.bind(page));
    page.goForward = flushFirst(page.goForward.bind(page));
    page.setContent = flushFirst(page.setContent.bind(page));

    await provide(page);

    const final = await settleWithin(
      page.coverage.stopJSCoverage(),
      STOP_COVERAGE_TIMEOUT_MS,
    );
    if (final !== null) {
      // The session can already be gone when the page closed itself, and a
      // coverage detail must never fail somebody's test.
      await session.detach().catch(() => {});
    } else {
      // No detach: it waits on the same page and hung for the rest of the
      // slot when measured. The context closes straight after this fixture
      // and takes the session with it.
      const description =
        `The page stopped answering: stopJSCoverage did not return within ` +
        `${STOP_COVERAGE_TIMEOUT_MS}ms of teardown. Kept the ` +
        `${snapshots.length} snapshot(s) taken before its navigations; the ` +
        `rest of its browser coverage is lost.`;
      // The annotation is for the HTML report. The gate's line reporter
      // prints no annotations, so the warning is what ties the coverage
      // step's refusal, minutes later, back to the moment the page stalled;
      // the ledger entry below is what makes that step refuse.
      testInfo.annotations.push({ type: "coverage", description });
      console.warn(
        `[coverage] ${testInfo.titlePath.join(" > ")}: ${description}`,
      );
      // Before #1074 this page's teardown timed out and left a `started`
      // record; now teardown finishes, so the ledger has to carry the loss
      // itself or the report step would read the page as whole (#1007).
      lostFlushes.push(description);
    }

    const merged = mergeV8Coverage(
      final === null ? snapshots : [...snapshots, final],
      (url) => readIfExists(diskPathFor(url)),
    );
    if (merged.length === 0) {
      // A page the test asked for and never navigated ran no script, or a
      // cut-short teardown kept only a snapshot of about:blank. monocart
      // does not throw on an empty array: it logs "The added coverage data
      // must be Array(V8)" as an error and adds nothing, which reads as a
      // failure in the gate log. So nothing is handed over; a cut-short
      // teardown's loss is already in lostFlushes.
      outcome = { status: "no-script" };
    } else {
      // Every instance shares the same outputDir, so add() appends to one
      // on-disk cache that coverage-e2e.mjs reads at generate() time.
      const added = await new CoverageReport(coverageOptions).add(merged);
      outcome = added
        ? { status: "cached", cacheId: added.id }
        : { status: "refused" };
    }
    writeLedger();
  },
});

export { expect };
