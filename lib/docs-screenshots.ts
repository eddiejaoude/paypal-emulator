/**
 * The docs screenshots' shared contract (#1428): where they are served from
 * and the exact pixel size every one of them has.
 *
 * Two consumers have to agree on it. The generator
 * (scripts/docs-screenshots) draws the frame to these measurements and
 * refuses an image of any other size, and the docs `img` mapping
 * (mdx-components.tsx) gives each image its width and height up front, so a
 * page does not shift when an image arrives.
 */

/** Served from here; written to `public` + this path. */
export const DOCS_SCREENSHOT_PATH = "/images/docs";

/** The browser window each surface is captured in, in CSS pixels. */
export const DOCS_SCREENSHOT_VIEWPORT = { width: 1440, height: 900 } as const;

/**
 * The frame around the capture, in CSS pixels. Every height is fixed rather
 * than left to font metrics, so the total below is exact.
 */
export const DOCS_SCREENSHOT_FRAME = {
  padTop: 28,
  padX: 40,
  padBottom: 40,
  brandRow: 28,
  brandGap: 18,
  windowBar: 36,
  border: 1,
} as const;

const f = DOCS_SCREENSHOT_FRAME;
const v = DOCS_SCREENSHOT_VIEWPORT;

/** The rendered image, in pixels (it is captured at a device scale of 1). */
export const DOCS_SCREENSHOT_SIZE = {
  width: f.padX * 2 + f.border * 2 + v.width,
  // window top border, bar, bar's bottom border, capture, window bottom border
  height:
    f.padTop +
    f.brandRow +
    f.brandGap +
    f.border +
    f.windowBar +
    f.border +
    v.height +
    f.border +
    f.padBottom,
} as const;
