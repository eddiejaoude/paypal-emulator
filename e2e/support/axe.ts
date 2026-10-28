import AxeBuilder from "@axe-core/playwright";
import { expect } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import type { AxeResults, Result as Violation } from "axe-core";

/**
 * The axe audit every route in e2e/a11y.spec.ts runs through (#73 §2.8).
 *
 * PayPal Emulator carries an `accessibility` label and hand-written evidence — one
 * canvas-composited contrast measurement, a scattering of `aria-pressed` /
 * `role=dialog` assertions — and nothing automated behind it. This fixture is
 * the automated half: WCAG 2 A/AA plus axe's best-practice rules over the
 * rendered page, failing the run on anything axe rates serious or critical.
 *
 * Why that severity line: axe's `minor` and `moderate` findings here are
 * advisory (a landmark that could be named, a heading rank skipped inside a
 * card). `serious` and `critical` are the ones a keyboard or screen-reader
 * user cannot work around — unlabelled controls, unreachable dialogs, text
 * nobody can read against its background. The lower two are printed to the
 * run log, so they are visible before anyone decides to ignore them.
 */

/** axe severities that fail the run. */
const FAILING_IMPACTS = new Set(["serious", "critical"]);

/**
 * Rules this suite turns off, each with the reason. An exclusion with no
 * justification is an unmeasured claim, which is the thing #73 is about — so
 * a rule earns a line here only with its measurement and its replacement.
 */
const DISABLED_RULES: Record<string, string> = {
  // Not dropped: expectNoSeriousA11yViolations asserts the same property
  // (a non-empty document title) with Playwright's auto-waiting toHaveTitle.
  // axe samples document.title once, and Next streams page metadata
  // (generate-metadata.md, "Streaming metadata"), so a page can be untitled
  // for a moment AFTER it has rendered: measured on `next start` (#508), a
  // client navigation commits with zero <title> elements until the metadata
  // stream lands, and the header's live router.refresh() after a proxy call
  // blanked a settled Explorer for ~300ms in 2 of 8 sends. An audit that
  // landed in either window failed on a page that has a title.
  "document-title":
    "sampled once against a title Next streams in; asserted by toHaveTitle instead (#508)",
};

/** A configured audit for `page`. Fresh per page; it never mutates the DOM. */
function auditOf(page: Page): AxeBuilder {
  return new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"])
    .disableRules(Object.keys(DISABLED_RULES));
}

/** One block per violation: rule, impact, every failing node, and the fix. */
function report(violations: Violation[]): string {
  return violations
    .map((violation) => {
      const nodes = violation.nodes
        .map(
          (node) =>
            `      ${node.target.join(" ")}\n        ${node.failureSummary?.replace(/\n/g, "\n        ")}`,
        )
        .join("\n");
      return `  [${violation.impact}] ${violation.id}: ${violation.help}\n    ${violation.helpUrl}\n${nodes}`;
    })
    .join("\n");
}

/**
 * One line per rule that threw, naming the rule, axe's message, and the node
 * it was on.
 *
 * A rule that throws on one node returns no verdict for any node: axe files
 * the error under `incomplete` and reports zero violations, so an audit that
 * reads only `violations` passes while that rule checked nothing. Measured on
 * #574 and #669: color-contrast threw on the first JSON key of every capture
 * delivery's payload drawer, and the page-wide drawer audit had passed for as
 * long as it existed with three zinc-500 labels at 3.67 to 3.96:1 on screen.
 */
function ruleErrors(incomplete: AxeResults["incomplete"]): string[] {
  return incomplete.flatMap((result) =>
    result.error
      ? [
          `${result.id}: ${result.error.message} on ${result.nodes
            .map((node) => `${node.target.join(" ")} ${node.html}`)
            .join(", ")}`,
        ]
      : [],
  );
}

/**
 * Audit one axe rule and fail on every finding, regardless of impact, or when
 * the rule could not run.
 *
 * The severity-gated audit below only logs minor and moderate findings, so this
 * pins an advisory that a focused fix cleared (#513). `label` names the surface
 * in the failure report. `include` narrows the audit to one region. Returns
 * axe's results, so a caller can prove the rule had nodes to check.
 */
export async function expectNoViolationsOfRule(
  page: Page,
  label: string,
  ruleId: string,
  include?: string,
): Promise<AxeResults> {
  // A disabled rule would be selected and then switched off, so axe would
  // run nothing and the pin would pass while checking nothing.
  if (ruleId in DISABLED_RULES) {
    throw new Error(
      `${ruleId} is disabled in DISABLED_RULES: ${DISABLED_RULES[ruleId]}`,
    );
  }
  const audit = new AxeBuilder({ page })
    .withRules(ruleId)
    .disableRules(Object.keys(DISABLED_RULES));
  if (include) audit.include(include);
  const results = await audit.analyze();
  expect(
    ruleErrors(results.incomplete),
    `${label}: axe could not run ${ruleId}`,
  ).toEqual([]);
  expect(
    results.violations.map(
      (violation) => `${violation.impact}: ${violation.id}`,
    ),
    `${label}\n${report(results.violations)}`,
  ).toEqual([]);
  return results;
}

/**
 * The axe rules that read a page's outline. axe rates all three moderate, so
 * the severity-gated audit below only logs them, which is how /approve shipped
 * with no main landmark and no heading while its audit passed (#670).
 */
const OUTLINE_RULES = ["landmark-one-main", "page-has-heading-one", "region"];

/**
 * Assert a page's outline: exactly one main landmark, all content inside a
 * landmark, and exactly one `<h1>`, whose text is `h1`.
 *
 * For a page that stands outside the layouts that supply `<main id="main">`.
 * The role counts cover what axe does not fail on: a second `<main>` or a
 * second `<h1>`. `label` names the surface and state in the failure report.
 */
export async function expectPageOutline(
  page: Page,
  label: string,
  h1: string | RegExp,
): Promise<void> {
  await expect(page.getByRole("main"), `${label}: one main`).toHaveCount(1);
  const headings = page.getByRole("heading", { level: 1 });
  await expect(headings, `${label}: one h1`).toHaveCount(1);
  await expect(headings, `${label}: the h1`).toHaveText(h1);
  for (const rule of OUTLINE_RULES) {
    await expectNoViolationsOfRule(page, label, rule);
  }
}

/**
 * Audit the page as it currently stands; fail on serious/critical findings,
 * and on any rule that could not run.
 *
 * `label` is what the failure message calls the surface: a route, or a route
 * plus the state it was put in, since axe sees only what is on screen when it
 * runs. `exclude` carves out only a known, separately tracked violation.
 */
export async function expectNoSeriousA11yViolations(
  page: Page,
  label: string,
  exclude?: string,
): Promise<void> {
  // The rule axe is told to skip, asserted the way it can be true: once the
  // streamed title has landed, it is non-empty (see DISABLED_RULES).
  await expect(page, `${label} has a document title`).toHaveTitle(/\S/);
  const audit = auditOf(page);
  if (exclude) audit.exclude(exclude);
  const { violations, incomplete } = await audit.analyze();
  // Before the severity check: a rule that threw reported no violations, so
  // an empty list below would say nothing about it (see ruleErrors).
  expect(ruleErrors(incomplete), `${label}: axe could not run`).toEqual([]);
  const failing = violations.filter(
    (violation) => violation.impact && FAILING_IMPACTS.has(violation.impact),
  );
  const advisory = violations.filter(
    (violation) => !failing.includes(violation),
  );

  if (advisory.length > 0) {
    console.log(`axe advisory findings on ${label}:\n${report(advisory)}`);
  }

  // Compared as rule ids so a failure reads as a list of rules, with the
  // nodes and remediation in the message rather than in a diff of axe's
  // whole result object.
  expect(
    failing.map((violation) => `${violation.impact}: ${violation.id}`),
    `${label}\n${report(failing)}`,
  ).toEqual([]);
}

/**
 * Grow the viewport until no scroll region in `region` that grows with the
 * viewport still scrolls, so axe can audit all of it (#669).
 *
 * A workaround for an axe-core defect, measured on 4.13.0, the latest release
 * when this was written. axe files each node in a grid per scroll region,
 * clipped to its `overflow: hidden` ancestors (in PayPal Emulator, the viewport-tall
 * <body>), then locates a scroll region nested in another by the inner
 * region's UNCLIPPED midpoint (getRectStack in axe-core's axe.js). When that
 * midpoint is below the clipped grid, color-contrast throws "Element midpoint
 * exceeds the grid bounds" and checks nothing on the page. Measured at 1280
 * by 720, the a11y project's Desktop Chrome viewport: the capture delivery's
 * payload <pre> ran from y=614 to y=1832 inside the scrolling drawer body,
 * and 12 of the 13 seeded deliveries threw; the catalog diff's code block
 * inside the scrolling <main> threw the same way.
 * A ten-line page with nothing from PayPal Emulator reproduces it, and it passes with
 * <body> not clipped. Upstream: the same assertion was fixed for text rects
 * in dequelabs/axe-core#4253, and dequelabs/axe-core#4799 (open) is the
 * scroll-region grid placement it rests on; neither covers this path.
 *
 * A region capped by its own height (a max-height, or a fixed height) keeps
 * scrolling: it is left alone, because once its parent no longer scrolls its
 * midpoint is on screen. Capped means its clientHeight did not change when
 * the viewport grew, which no computed style says on its own.
 */
export async function fitToViewport(
  page: Page,
  region: Locator,
): Promise<void> {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("fitToViewport needs a set viewport");
  let height = viewport.height;
  // Bounded: each pass grows by the largest overflow, and a region taller
  // than its content stops overflowing, so two passes settle a nested pair.
  for (let pass = 0; ; pass++) {
    const overflowing = await region.evaluate((root, pass) => {
      // Each region's clientHeight at the previous pass, kept in the page
      // so a region is followed by identity rather than by DOM position.
      const state = window as Window & {
        fitToViewportHeights?: WeakMap<Element, number>;
      };
      if (pass === 0 || !state.fitToViewportHeights) {
        state.fitToViewportHeights = new WeakMap();
      }
      const heights = state.fitToViewportHeights;
      return [root, ...root.querySelectorAll("*")].flatMap((element) => {
        if (!/auto|scroll/.test(getComputedStyle(element).overflowY)) {
          return [];
        }
        const capped = heights.get(element) === element.clientHeight;
        heights.set(element, element.clientHeight);
        const overflow = element.scrollHeight - element.clientHeight;
        if (capped || overflow <= 0) return [];
        const name = [element.localName, ...element.classList].join(".");
        return [{ name, overflow }];
      });
    }, pass);
    if (overflowing.length === 0) return;
    if (pass === 4) {
      throw new Error(
        `fitToViewport: ${overflowing.map((r) => r.name).join(", ")} ` +
          `still overflows at ${height}px tall`,
      );
    }
    height += Math.max(...overflowing.map((r) => r.overflow));
    await page.setViewportSize({ width: viewport.width, height });
  }
}
