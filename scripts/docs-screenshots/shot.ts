import type { Locator, Page } from "@playwright/test";
import type { LabelPlace } from "./frame";

/**
 * One docs screenshot: which surface to open, how to reach the state worth
 * showing, and what to highlight in it.
 *
 * Only `import type` from @playwright/test in a shot file: the manifest is
 * also loaded by a unit test (tests/unit/docs-screenshots.test.ts), outside
 * the Playwright runner.
 */
export type Shot = {
  /** File name under public/images/docs, without `.png`: lowercase words joined by hyphens. */
  name: string;
  /** The docs route that embeds the image, for example "/docs/webhooks". */
  docs: string;
  /** The PayPal Emulator route to open, path and query only. */
  route: string;
  /** The caption in the frame's brand row, for example "Webhooks: event details". */
  title: string;
  /** Steps after the page loads that reach the state worth showing. */
  prepare?: (page: Page) => Promise<void>;
  /** Visible once that state is reached. */
  ready: (page: Page) => Locator;
  /** What to point at, numbered in this order. The first is scrolled into view. */
  highlights: Highlight[];
};

export type Highlight = {
  target: (page: Page) => Locator;
  /** Sentence case, no full stop, short enough for one line (about 50 characters). */
  label: string;
  /**
   * The side of the outline the label goes on, when the first clear side
   * would cover what the label is about (frame.ts, labelPositions).
   */
  place?: LabelPlace;
};
