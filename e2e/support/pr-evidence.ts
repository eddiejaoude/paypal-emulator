import { resolve } from "node:path";
import type { Page, PlaywrightTestProject } from "@playwright/test";

/**
 * `PW_PR_EVIDENCE=1`: the opt-in evidence mode the house rules name for a
 * pull request's before and after pair (#498). Off, a run is exactly what it
 * was before this module existed: nothing here is read unless the flag is
 * the string "1", so "true", "0" and an empty value are all a normal run.
 *
 * What the mode is for is COMPARABILITY. A before image taken at the base SHA
 * and an after image taken at the head SHA only show the change when
 * everything else on screen is held still, so the mode pins every input that
 * moves pixels without being the change: the viewport, the color scheme,
 * motion, the timezone and the clock, on both sides of the render. Each spec
 * used to pick those for itself, which was six answers to one question.
 *
 * It does not choose WHICH tests run. Evidence is one focused scenario, named
 * on the command line (CONTRIBUTING.md, "Pull request evidence"); turning the
 * flag on for the whole suite would record a video of every test.
 */
export const PR_EVIDENCE = process.env.PW_PR_EVIDENCE === "1";

/**
 * The one instant both halves of an evidence render believe it is: every
 * Studio server's `Date` (through e2e/support/frozen-clock.cjs) and the
 * browser's (page.clock.setFixedTime in the coverage fixture).
 *
 * One instant, not the visual project's two (FROZEN_NOW in
 * playwright.config.ts has that story), because this one is AFTER the seed's
 * newest absolute row (lib/mock.ts, the `Webhook fired` timeline entry at
 * 2026-06-14T14:23:02Z) by more than the re-base window in
 * lib/sample-freshness.ts. So whatever the seed holds, the
 * newest sample row ends up at or before this instant, a browser on the same
 * instant reads every age as positive, and a row the scenario creates is
 * stamped with the same instant. Move it only forward of a newer seed row,
 * never behind one.
 */
export const EVIDENCE_NOW = "2026-06-16T14:23:45.000Z";

/** The viewport a project with no device viewport of its own is captured at. */
export const EVIDENCE_VIEWPORT = { width: 1280, height: 720 };

/**
 * The SERVER half of the pins, merged into every Studio server's environment
 * in evidence mode. A server whose own `env` sets one of these keeps its own
 * value: the visual server's frozen clock is its baselines' contract.
 */
export const EVIDENCE_SERVER_ENV: Readonly<Record<string, string>> = {
  NODE_OPTIONS: "--require ./e2e/support/frozen-clock.cjs",
  STUDIO_FROZEN_NOW: EVIDENCE_NOW,
  TZ: "UTC",
};

/**
 * The BROWSER half, layered over a project's own `use` so the mode wins over
 * the device descriptor every project spreads.
 *
 * The viewport is the project's device viewport where it has one, because a
 * Pixel 7 capture at a desktop width would be evidence of a layout no phone
 * renders; every descriptor's viewport is a fixed size, so the mode only has
 * to make sure one is set. The video is recorded at that same size: left
 * unset, Playwright scales it down to fit 800x800 (types/test.d.ts, `video`).
 *
 * `colorScheme: "dark"` because the app forces its dark theme in CSS, and a
 * light-scheme capture would only differ the day that stops being true.
 * `reducedMotion` is a top-level test option from @playwright/test 1.63
 * (types/test.d.ts, PlaywrightTestOptions; lib/index.js reads it before
 * `contextOptions.reducedMotion`), so it is spelled here rather than under
 * `contextOptions`, which would replace a project's own context options
 * wholesale. There is no `use.clock` in 1.63: the browser clock is pinned by
 * the coverage fixture every spec already imports.
 */
export function evidenceUse(
  use: PlaywrightTestProject["use"],
): PlaywrightTestProject["use"] {
  const viewport = use?.viewport ?? EVIDENCE_VIEWPORT;
  return {
    ...use,
    viewport,
    colorScheme: "dark",
    reducedMotion: "reduce",
    timezoneId: "UTC",
    trace: "on",
    video: { mode: "on", size: viewport },
  } satisfies PlaywrightTestProject["use"];
}

/**
 * Where the named screenshots go. Ignored by .gitignore, which is what lets a
 * capture leave the clean-tree reporter green (e2e/support/clean-tree-
 * reporter.ts compares what git can see before and after the run).
 */
export const EVIDENCE_DIR = "pr-evidence";

/** A stable, descriptive screenshot name: lowercase words joined by hyphens. */
const SHOT_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Save one named screenshot to `pr-evidence/<phase>/<name>.png`, the shape
 * the house rules give (`pr-evidence/before/dashboard-overview.png`), and
 * return its path.
 *
 * The phase comes from `PW_PR_EVIDENCE_PHASE` rather than from the spec, so
 * the same throwaway spec runs unchanged at the base SHA and at the head SHA.
 * Each refusal below is a mistake that would otherwise produce a misleading
 * pair: a screenshot outside evidence mode is not pinned, a missing phase
 * would write both halves to one place, and a free-form name could escape the
 * directory or collide with another scenario's image.
 */
export async function captureEvidence(
  page: Pick<Page, "screenshot">,
  name: string,
): Promise<string> {
  if (!PR_EVIDENCE) {
    throw new Error(
      `captureEvidence("${name}") needs PW_PR_EVIDENCE=1: outside evidence mode the viewport, clock and timezone are not pinned, so the image is not comparable.`,
    );
  }
  const phase = process.env.PW_PR_EVIDENCE_PHASE;
  if (phase !== "before" && phase !== "after") {
    throw new Error(
      `captureEvidence("${name}") needs PW_PR_EVIDENCE_PHASE=before or PW_PR_EVIDENCE_PHASE=after, got ${JSON.stringify(phase ?? null)}.`,
    );
  }
  if (!SHOT_NAME.test(name)) {
    throw new Error(
      `captureEvidence name ${JSON.stringify(name)} must be lowercase words joined by hyphens, for example "dashboard-overview".`,
    );
  }
  // page.screenshot creates the directories on the way to `path`.
  const path = resolve(__dirname, "../..", EVIDENCE_DIR, phase, `${name}.png`);
  await page.screenshot({ path });
  return path;
}
