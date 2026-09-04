/**
 * Freeze `Date` for one Studio server, so the visual snapshots are of a
 * dataset that never moves (#80).
 *
 * Preloaded with `NODE_OPTIONS=--require`, before Next loads, by the "visual"
 * webServer entry in playwright.config.ts. It is test support: no product
 * code knows it exists, and no other server runs with it.
 *
 * Why a frozen clock rather than masked timestamps: the offline seed writes
 * timestamps relative to `Date.now()` (lib/mock.ts, lib/sample-events.ts,
 * lib/sample-requests.ts) and `refreshSampleTimestamps` re-bases them onto
 * "now" whenever they go stale, so every row renders as an absolute string
 * that changes with the wall clock — "Sep 4, 2026, 2:30 PM" one run,
 * "…11:05 AM" the next. Playwright's `mask` paints over an element's box; it
 * cannot stop that box from being a different WIDTH, and a table column that
 * resizes shifts everything to its right. Masking hides a difference it
 * cannot prevent. Freezing the clock removes it: the seed is written at the
 * frozen instant, the re-base sees a dataset that is already current and does
 * nothing, and every formatter prints the same characters forever.
 *
 * Only `Date` is touched. Timers stay real, so nothing in the server hangs
 * waiting for a clock that never advances.
 */
const FROZEN_AT = Date.parse(process.env.STUDIO_FROZEN_NOW ?? "");

if (Number.isNaN(FROZEN_AT)) {
  throw new Error(
    `frozen-clock: STUDIO_FROZEN_NOW must be an ISO instant, got ${JSON.stringify(process.env.STUDIO_FROZEN_NOW)}. ` +
      `playwright.config.ts sets it for the "visual" server; nothing else should preload this file.`,
  );
}

const RealDate = Date;

class FrozenDate extends RealDate {
  constructor(...args) {
    // `new Date()` is the only form that reads the clock; every other
    // signature is parsing or arithmetic the caller supplied and must be
    // left exactly as it is.
    super(...(args.length === 0 ? [FROZEN_AT] : args));
  }

  static now() {
    return FROZEN_AT;
  }
}

globalThis.Date = FrozenDate;
