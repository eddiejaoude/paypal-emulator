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
 *
 * The instant moves in exactly one way: forward, when a test asks (#990).
 * A frozen clock makes every write share one timestamp, so a claim of the
 * form "this happened AFTER that" cannot hold, however the product compares
 * them: the Activity badge counts rows ingested strictly after the instant
 * the feed was last seen (lib/activity-store.ts), and under one frozen
 * instant the two are always equal. `POST /__frozen-clock/advance?ms=<n>`
 * moves this server's instant forward by `n` whole milliseconds and answers
 * with the new instant; the test awaits that answer, so every request it
 * makes afterwards sees the moved clock. Forward only, like a real clock: a
 * watermark the product keeps monotonic (markActivitySeen) must never be
 * left ahead of "now". The route is answered here, before Next sees the
 * request, so it exists only on a server started with this file preloaded.
 * e2e/support/pr-evidence.ts (advanceEvidenceClock) is the one caller.
 */
const http = require("node:http");

const FROZEN_AT = Date.parse(process.env.STUDIO_FROZEN_NOW ?? "");

if (Number.isNaN(FROZEN_AT)) {
  throw new Error(
    `frozen-clock: STUDIO_FROZEN_NOW must be an ISO instant, got ${JSON.stringify(process.env.STUDIO_FROZEN_NOW)}. ` +
      `playwright.config.ts sets it for the "visual" server and, under PW_PR_EVIDENCE=1, for every server; nothing else should preload this file.`,
  );
}

const RealDate = Date;

/** The instant this server believes it is. Only ever moves forward. */
let frozenAt = FROZEN_AT;

/** Where a test asks for time to pass. Spelled again in pr-evidence.ts. */
const ADVANCE_PATH = "/__frozen-clock/advance";

/** A positive whole number of milliseconds, with no sign, point or exponent. */
const WHOLE_MS = /^[1-9]\d*$/;

/**
 * Answer one advance request. A 400 or 405 leaves the instant where it was,
 * so a malformed call fails the test that made it instead of moving the
 * clock by something nobody asked for.
 */
function answerAdvance(request, response, url) {
  // Nothing is read from the body; drain it so the connection stays usable.
  request.resume();
  if (request.method !== "POST") {
    response.writeHead(405, { allow: "POST" }).end();
    return;
  }
  const raw = url.searchParams.get("ms") ?? "";
  const ms = Number(raw);
  const next = frozenAt + ms;
  if (
    !WHOLE_MS.test(raw) ||
    !Number.isSafeInteger(ms) ||
    Number.isNaN(new RealDate(next).getTime())
  ) {
    response
      .writeHead(400, { "content-type": "text/plain" })
      .end(
        `frozen-clock: ms must be a positive whole number of milliseconds, got ${JSON.stringify(raw)}`,
      );
    return;
  }
  frozenAt = next;
  response
    .writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ now: new RealDate(frozenAt).toISOString() }));
}

const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, ...args) {
  if (event === "request") {
    const [request, response] = args;
    if (request.url?.startsWith(ADVANCE_PATH)) {
      const url = new URL(request.url, "http://frozen-clock.invalid");
      if (url.pathname === ADVANCE_PATH) {
        answerAdvance(request, response, url);
        return true;
      }
    }
  }
  return emit.call(this, event, ...args);
};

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
      args.length === 0 ? [frozenAt] : args,
      newTarget === globalThis.Date ? target : newTarget,
    );
  },
  get(target, property, receiver) {
    if (property === "now") return () => frozenAt;
    return Reflect.get(target, property, receiver);
  },
});
