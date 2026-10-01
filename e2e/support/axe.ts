import AxeBuilder from "@axe-core/playwright";
import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import type { Result as Violation } from "axe-core";

/**
 * The axe audit every route in e2e/a11y.spec.ts runs through (#73 §2.8).
 *
 * Studio carries an `accessibility` label and hand-written evidence — one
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
 * Audit one axe rule and fail on every finding, regardless of impact.
 *
 * The severity-gated audit below only logs minor and moderate findings, so this
 * pins an advisory that a focused fix cleared (#513). `label` names the surface
 * in the failure report. `include` narrows the audit to one region, for a
 * surface where the rule cannot run page-wide (#669).
 */
export async function expectNoViolationsOfRule(
  page: Page,
  label: string,
  ruleId: string,
  include?: string,
): Promise<void> {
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
  const { violations, incomplete } = await audit.analyze();
  // A rule that throws on one node returns no verdict for any node: axe
  // files the error under `incomplete` and reports zero violations, so the
  // pin would pass while checking nothing. Measured on #574: color-contrast
  // threw on a JSON key in the capture delivery's payload drawer and audited
  // none of the labels this pin exists for (#669).
  expect(
    incomplete.flatMap((result) =>
      result.error ? [`${result.id}: ${result.error.message}`] : [],
    ),
    `${label}: axe could not run ${ruleId}`,
  ).toEqual([]);
  expect(
    violations.map((violation) => `${violation.impact}: ${violation.id}`),
    `${label}\n${report(violations)}`,
  ).toEqual([]);
}

/**
 * Audit the page as it currently stands; fail on serious/critical findings.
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
  const { violations } = await audit.analyze();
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
