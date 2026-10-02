/**
 * Freeze `Date` for one Studio server, so the visual snapshots are of a
 * dataset that never moves (#80).
 *
 * Preloaded with `NODE_OPTIONS=--require`, before Next loads, by the "visual"
 * webServer entry in playwright.config.ts, and by every Studio server in a
 * `PW_PR_EVIDENCE=1` run (e2e/support/pr-evidence.ts, #498). It is test
 * support: no product code knows it exists, and a normal run starts no other
 * server with it.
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
      `playwright.config.ts sets it for the "visual" server and, under PW_PR_EVIDENCE=1, for every server; nothing else should preload this file.`,
  );
}

const RealDate = Date;

/**
 * A Proxy, not a subclass. A `class FrozenDate extends Date` inherits
 * `Date.parse` / `Date.UTC` through the constructor's prototype chain, which
 * is fine in plain Node — and NOT fine inside a Turbopack server chunk,
 * where `Date.parse is not a function` took out every page that parses a
 * date (Test Lab, catalog). The proxy forwards property reads to the real
 * `Date` object, so every static survives however the module context reaches
 * for it, and only the two clock reads are answered from here.
 */
globalThis.Date = new Proxy(RealDate, {
  construct(target, args, newTarget) {
    // `new Date()` is the only form that reads the clock; every other
    // signature is parsing or arithmetic the caller supplied and must be
    // left exactly as it is.
    return Reflect.construct(
      target,
      args.length === 0 ? [FROZEN_AT] : args,
      newTarget === globalThis.Date ? target : newTarget,
    );
  },
  get(target, property, receiver) {
    if (property === "now") return () => FROZEN_AT;
    return Reflect.get(target, property, receiver);
  },
});
