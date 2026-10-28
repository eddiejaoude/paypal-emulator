import { existsSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { test, expect } from "./support/coverage-fixture";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";
import { SAMPLE_EMAILS, SAMPLE_EVENTS, SAMPLE_ORDERS } from "@/lib/sample-ids";
import { fmtCurrency } from "@/lib/format";
import type {
  Locator,
  Page,
  PageAssertionsToHaveScreenshotOptions,
} from "@playwright/test";

/**
 * Visual regression on the surfaces that are supposed to hold still (#73
 * Part 3): the landing page, the dashboard overview, the payments table, the
 * webhook payload drawer, the docs, the Test Lab, and the two states of the
 * recorded-journey surface that hold still (#448 — the block above those two
 * tests has the measurement for why the states carrying recorded evidence
 * cannot).
 *
 * Determinism comes from the server, not from tolerances. This project runs
 * against its own PayPal Emulator (port BASE-12) with a FROZEN clock, so the seeded
 * dataset is written at one fixed instant and every date the dashboard
 * renders is the same string on every run — see e2e/support/frozen-clock.cjs
 * for why masking a timestamp cell cannot achieve that (a masked cell still
 * resizes its column, and everything to its right moves with it).
 *
 * Two baseline sets are committed and Playwright picks the file for the
 * platform the run is on: macOS, because GitHub Actions is disabled for this
 * repository so the suite runs on the maintainer's machine, and Linux, taken
 * in the Playwright image against the day Actions comes back. A screenshot
 * compared across platforms compares font rasterizers, and since #379 that is
 * the ONLY axis the two sets differ along: the project pins UTC on both sides
 * of the render (playwright.config.ts), so a set is answerable to a platform
 * rather than to a platform and whatever timezone the shell that launched it
 * was in. CONTRIBUTING.md has a command per set and says what environment
 * each set is answerable to. A shot with no baseline for the platform the run
 * is on skips itself (every shot goes through `shot` below) rather than
 * writing an expectation this run just made and then comparing against it.
 *
 * What is deliberately NOT here: anything mid-animation or mid-fetch. Each
 * shot waits for the content it is about, and the toast host is empty on a
 * page nobody has acted on.
 */

// `colorScheme` and `reducedMotion` are pinned on the project itself
// (playwright.config.ts) rather than in this file, beside the frozen clock,
// at DIFFERENT depths — `colorScheme` under `use`, `reducedMotion` under
// `use.contextOptions`. @playwright/test 1.63 also accepts `reducedMotion`
// directly under `use`; the nested form is kept because it is the one the
// committed baselines were last regenerated under. Neither is what holds
// these eight shots still: `toHaveScreenshot` defaults to
// `animations: "disabled"`, so the matcher has already dealt with every CSS
// animation in frame before it compares a byte. Measured — the first
// baselines were taken on 1.62 under the flat spelling, which that version
// dropped, i.e. with the preference never applied, and they were
// byte-identical with it applied.
//
// "Dealt with" is not "left alone", and that is why the preference matters:
// the matcher FINISHES finite animations, which fires their `animationend`,
// which is what drives the landing diagram's mode cycle. See the config for
// the measurement. The first test below is what stops the option being
// re-tidied away (#216).

/** Where Playwright looks for this file's baselines. */
const SNAPSHOT_DIR = join(__dirname, "visual.spec.ts-snapshots");

/**
 * The platform whose baselines are required. `process.platform` in every real
 * run; the env var is a one-line TEST SEAM so the guard itself can be
 * exercised on this Mac (there is no Linux host to try it on) — nothing in the
 * app reads it, and setting it cannot make a comparison pass.
 */
const PLATFORM =
  process.env.PAYPAL_EMULATOR_E2E_VISUAL_PLATFORM || process.platform;

/**
 * The baseline `toHaveScreenshot(name)` compares against on this platform.
 * Playwright injects this spec's project name (`-visual-`) into the snapshot
 * path, so a shot named "foo.png" answers to foo-visual-<PLATFORM>.png here.
 */
function baselineFor(name: string): string {
  const base = name.endsWith(".png") ? name.slice(0, -".png".length) : name;
  return join(SNAPSHOT_DIR, `${base}-visual-${PLATFORM}.png`);
}

/**
 * Take a visual shot, skipping this test when the running platform has no
 * baseline committed for it. This is the file's ONLY `toHaveScreenshot`
 * call, which is what makes the guard unforgettable rather than merely
 * conventional: the matcher has one call site to grep for, so a new shot has
 * nowhere else to be taken from. A shot with no baseline for this platform
 * skips instead of writing its own expectation and failing under
 * `retries: 0`, which is the #175 failure this guard exists to prevent. Six
 * of the eight are darwin-only today: the two journey states, and the four
 * whose linux pair was deleted as stale rather than compared against (see
 * CONTRIBUTING.md, Visual baselines).
 *
 * `target` is whatever the shot is of, the page or a locator, and the two
 * overloads keep the option sets apart: a page shot may pass `fullPage` and
 * `clip`, a locator shot may not, because `LocatorAssertions.toHaveScreenshot`
 * takes neither (playwright/types/test.d.ts). Playwright exports a named type
 * for the page set only; the locator set is DERIVED from it by omitting those
 * two rather than retyped, so a Playwright upgrade that adds an option cannot
 * leave the two lists disagreeing. The implementation takes the union, and
 * `expect` resolves the matcher off it without a cast (`SpecificMatchers`
 * distributes over the union), so the single call site survives the split.
 */
type LocatorShotOptions = Omit<
  PageAssertionsToHaveScreenshotOptions,
  "fullPage" | "clip"
>;

async function shot(
  name: string,
  target: Page,
  options?: PageAssertionsToHaveScreenshotOptions,
): Promise<void>;
async function shot(
  name: string,
  target: Locator,
  options?: LocatorShotOptions,
): Promise<void>;
async function shot(
  name: string,
  target: Page | Locator,
  options?: PageAssertionsToHaveScreenshotOptions,
): Promise<void> {
  test.skip(
    !existsSync(baselineFor(name)),
    `visual: no ${name} baseline committed for ${PLATFORM}; take it on ` +
      `${PLATFORM} (CONTRIBUTING.md) to enable this shot`,
  );
  await expect(target).toHaveScreenshot(name, options);
}

/**
 * Wait for the page to be visually settled: fonts loaded (a fallback face
 * shifts every line of text), no pending network, and the navigation rail's
 * health verdict arrived where there is a rail.
 *
 * The health chip is the one piece of the shell that lands AFTER the load
 * event: #454 serves it from its own uncached endpoint and fetches it once
 * the shell has painted, deliberately, so the emulator and PayPal probes
 * stay off the layout's blocking path. `networkidle` does not cover a
 * request that has not started yet, and the chip's arrival makes the Health
 * row one pixel taller, so a full-page shot taken before it is a different
 * IMAGE from one taken after: 1280x900 against 1280x901, which fails as a
 * size mismatch rather than as a pixel diff. Waiting for the verdict rather
 * than for `Checking` is the point, since the loading chip is the narrower
 * of the two states.
 *
 * Keyed on the Health ROW, not on the rail: the docs have an `aside nav` of
 * their own, so waiting wherever one exists made the docs shot wait thirty
 * seconds for a chip that page never renders.
 */
async function settled(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready);
  const healthRow = page
    .locator("aside nav")
    .getByRole("link", { name: /^Health/ });
  if ((await healthRow.count()) > 0) {
    await healthRow
      .getByText(/^(?:Unknown|\d+ (?:pass|warn|fail))$/)
      .waitFor({ state: "visible" });
  }
}

/** Whether this page's context asked the CSS engine for reduced motion. */
function prefersReducedMotion(page: Page): Promise<boolean> {
  return page.evaluate(
    () => matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
}

/**
 * The play state of every `dashdraw` animation the page is running, as the
 * page itself reports it. `dashdraw` is the keyframe React Flow marches its
 * animated edges with (@xyflow/react dist/style.css), so this is the marching
 * dashes and nothing else.
 *
 * `instanceof CSSAnimation` narrows to animations declared by a CSS
 * `animation` property, which excludes scripted `element.animate()` ones. It
 * does NOT say where the declaration came from: an inline `style` attribute
 * yields a `CSSAnimation` too. What ruled the inline-style hypothesis out for
 * #252 was reading the ELEMENT: the animated path's `style` attribute carries
 * only `stroke`, `stroke-width`, `opacity` and `transition`, with no
 * `animation` in it, while `getComputedStyle(path).animationName` was
 * `dashdraw`. A `document.styleSheets` walk could not have answered it, because
 * a stylesheet walk cannot see an inline attribute at all; that walk settled a
 * different question, which rule won the cascade.
 *
 * Returns the play states alone, so the reduce and no-preference halves of
 * the test below compare the same shape of value.
 */
function dashdrawAnimations(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    document
      .getAnimations()
      .filter(
        (animation): animation is CSSAnimation =>
          animation instanceof CSSAnimation &&
          animation.animationName === "dashdraw",
      )
      .map((animation) => animation.playState),
  );
}

/**
 * "Jun 14, 2026, 02:23 PM" for an instant, in UTC whatever this process's
 * timezone is: the oracle the server half of the timezone test compares the
 * served HTML against (#379). Two skeletons rather than one combined
 * pattern, joined with ", " and with ICU's narrow no-break space normalised,
 * because that is the shape lib/format.ts produces and this must not be
 * lib/format.ts: `fmtDateTimeMedium` resolves the timezone of whatever
 * process calls it, which here is the test runner rather than PayPal Emulator.
 */
const UTC_DATE = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
  year: "numeric",
});
const UTC_TIME = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  hour: "2-digit",
  minute: "2-digit",
});

/**
 * The "visual" server's own data dir, wiped and re-seeded on every boot
 * (e2e/support/data-dirs.mjs). Read here for the same reason
 * e2e/webhook-verify.spec.ts reads its server's file: some claims are about
 * what PayPal Emulator STORED, and the only witness to that is the store.
 */
const VISUAL_DATA_DIR = E2E_DATA_DIRS.visual;

/** The figures the Overview must be reporting, as the store itself has them. */
type StoreFigures = {
  /** Gross per currency, leading currency first — the card's own order. */
  revenue: { currency: string; gross: number }[];
  completedPayments: number;
  activeSubscriptions: number;
  /** The newest payment row: what "Recent Payments" must lead with. */
  leadPayment: {
    /** PayPal's id, as the row prints it (order id, or transaction id). */
    paypalId: string;
    customer: string;
    amount: number;
    currency: string;
    /** When the store says it was created: an ISO instant, UTC. */
    createdAt: string;
  };
};

/**
 * What the offline store actually holds, so the screenshot below is compared
 * against a dataset something has vouched for.
 *
 * This exists because a screenshot comparison answers "the same as last
 * time?" and never "is this right?". The `dashboard-overview.png` this test
 * used to pass against was a render of the PRE-SYNC FALLBACK: `mockStats` in
 * lib/mock.ts, a fabricated headline of $24,863.50 over 312 completed
 * payments and 546 active subscriptions that no fixture in the repo produces,
 * served because the first `/dashboard` render of a fresh server beat the
 * offline seed to the database (#274; instrumentation.ts holds the fix). It
 * contradicted itself on its face — the scope chip reads `sync_meta` and said
 * "No payment data yet" while the cards, reading rows, reported thousands —
 * and the matcher had no opinion about any of it.
 *
 * Read from SQLite rather than derived from `mockPayments`, for two reasons.
 * The fixtures cannot be imported here at all: lib/mock reaches `server-only`
 * through lib/sample-events → lib/emulator/signature, and a spec that imports
 * it fails to load. And the store is the stronger witness anyway — a card
 * that agrees with the rows behind it cannot be a constant from a fallback
 * branch, which is exactly what the bad baseline was. The dataset's IDENTITY
 * is pinned separately, against the sample ids, so an agreeing pair of wrong
 * numbers still fails.
 *
 * The SQL is each metric's plain definition, matching lib/sync-store's
 * `getPaymentAggregates` and `countActiveSubscribers`: gross is every
 * positive row PayPal reports as captured (COMPLETED, or refunded later),
 * grouped by currency; completed counts rows still COMPLETED; and the lead
 * row is `created_at DESC, row_key DESC`, the order the page asks for.
 */
async function readStoreFigures(): Promise<StoreFigures> {
  const db = createClient({ url: `file:${VISUAL_DATA_DIR}/offline.db` });
  try {
    const [money, subscribers, lead] = await Promise.all([
      db.execute(
        `SELECT currency,
                ROUND(COALESCE(SUM(CASE WHEN amount > 0
                       AND status IN ('COMPLETED','REFUNDED','PARTIALLY_REFUNDED')
                       THEN amount END), 0), 2) AS gross,
                COUNT(CASE WHEN amount > 0 AND status = 'COMPLETED'
                      THEN 1 END) AS completed
           FROM synced_transactions
          GROUP BY currency
          ORDER BY gross DESC`,
      ),
      db.execute(
        `SELECT COUNT(*) AS active FROM subscribers WHERE status = 'ACTIVE'`,
      ),
      db.execute(
        `SELECT row_key, transaction_id, kind, customer, amount, currency,
                created_at
           FROM synced_transactions
          ORDER BY created_at DESC, row_key DESC
          LIMIT 1`,
      ),
    ]);

    const row = lead.rows[0];
    if (!row) {
      throw new Error(
        `${VISUAL_DATA_DIR}/offline.db holds no payments: the offline seed ` +
          `did not run, so there is nothing worth photographing`,
      );
    }

    return {
      revenue: money.rows.map((r) => ({
        currency: String(r.currency),
        gross: Number(r.gross ?? 0),
      })),
      completedPayments: money.rows.reduce(
        (total, r) => total + Number(r.completed ?? 0),
        0,
      ),
      activeSubscriptions: Number(subscribers.rows[0]?.active ?? 0),
      leadPayment: {
        // An order's row key IS its PayPal id; a reporting row's is derived,
        // so that one prints its transaction id (lib/payment-key.ts).
        paypalId: String(
          row.kind === "order" ? row.row_key : row.transaction_id,
        ),
        customer: String(row.customer),
        amount: Number(row.amount),
        currency: String(row.currency),
        createdAt: String(row.created_at),
      },
    };
  } finally {
    db.close();
  }
}

/**
 * How many journeys this server has recorded.
 *
 * Zero is the state the two journey shots below are of, and the guard that
 * keeps them honest. It guards the Overview and payments shots too: opening a
 * recording writes a `journeys` row (lib/journey-store.ts) and recording
 * through it writes payment rows, so a non-zero count means this data dir is
 * no longer the untouched seed every shot in this file assumes.
 */
async function countJourneys(): Promise<number> {
  const db = createClient({ url: `file:${VISUAL_DATA_DIR}/offline.db` });
  try {
    const counted = await db.execute(`SELECT COUNT(*) AS n FROM journeys`);
    return Number(counted.rows[0]?.n ?? 0);
  } finally {
    db.close();
  }
}

/**
 * The scope chip a freshly-seeded offline PayPal Emulator prints. Transcribed rather
 * than imported: `paymentScopeLabel` lives in lib/dashboard-metrics, which
 * reaches `server-only` through lib/paypal-api.
 *
 * "loaded just now" holds whatever PAYPAL_EMULATOR_FROZEN_NOW is set to, because the
 * seed runs on the same frozen clock the page renders with — the timestamp
 * and the "now" it is compared against are one value. The wording that must
 * NEVER appear beside a non-zero card is the empty-scope branch's, "No
 * payment data yet".
 */
const SEEDED_SCOPE_CHIP = "Revenue & payments: Sample data · loaded just now";

/**
 * The big number on an Overview stat card, found from its label.
 *
 * `StatCard` renders `<card><div><p>label</p><icon/></div><p>value</p>…`
 * (components/ui/stat-card.tsx), so the value is the first `<p>` after the
 * label's row. Structural because the cards carry no test id, and precise
 * because each card also carries its definition as `sr-only` text that
 * repeats the same figures — a `toContainText` on the whole card would pass
 * on the tooltip while the headline said something else.
 */
function statValue(scope: Locator, label: string): Locator {
  return scope
    .getByText(label, { exact: true })
    .locator("xpath=../following-sibling::p[1]");
}

/**
 * How far ahead of the seed's newest row the browser clock is pinned. The
 * browser clock is a SEPARATE, later instant from the server's FROZEN_NOW;
 * playwright.config.ts, beside FROZEN_NOW, is the one home for WHY the two
 * deliberately differ (server before the seed so the sample dates are not
 * re-based, browser after it so ages are positive). Here just the offset: a
 * day of margin keeps every activity-feed age positive and covers any webhook
 * or subscriber the feed shows that is newer than the newest payment. The
 * labels are stable because BOTH ends are fixed (the seed instant and this
 * pin), not because the offset is large, so widening it only moves labels for
 * nothing.
 */
const ACTIVITY_CLOCK_AHEAD_MS = 24 * 60 * 60 * 1000;

/**
 * The instant the visual project pins the BROWSER clock to: the seed's newest
 * transaction plus ACTIVITY_CLOCK_AHEAD_MS. Reuses readStoreFigures (which
 * already reads leadPayment.createdAt and throws when the seed is empty), so
 * the pin tracks the seed through one code path rather than a second store
 * read, and never a literal that could drift from the data.
 */
async function visualBrowserNow(): Promise<number> {
  const { leadPayment } = await readStoreFigures();
  return new Date(leadPayment.createdAt).getTime() + ACTIVITY_CLOCK_AHEAD_MS;
}

test.describe("Visual regression", () => {
  // Pin the browser clock for every shot in this project (the mechanism, not
  // one screenshot); WHY it is a later instant than the server clock is beside
  // FROZEN_NOW in playwright.config.ts. setFixedTime holds Date.now() and
  // new Date() fixed AT ALL TIMES while leaving timers running (playwright-core
  // types.d.ts:20204). `install` (:20126) fakes setTimeout/setInterval too AND
  // lets Date.now() PROGRESS as they fire (its own docs, :20150-20161), so the
  // SSE-refresh debounce (components/layout/header/index.tsx:105-112) and the
  // health-status debounce (components/layout/health-nav-status.tsx:76-77)
  // firing during load would advance the clock past the pin and break the
  // toBe(pinned) assertion in "the project pins the browser clock ahead of the
  // seed". The activity feed itself is event-driven, not polled
  // (components/layout/activity-feed.tsx:110-141), so it is not the reason. Set
  // before any navigation, so the first hydrated render sees the fixed clock.
  test.beforeEach(async ({ page }) => {
    await page.clock.setFixedTime(await visualBrowserNow());
    // The rail's example store line depends on whether anything holds port
    // 2998 on the machine taking the shot (#1030), so the probe is answered
    // here. "Running" keeps the rail as the committed baselines drew it;
    // the "not running" line is asserted in e2e/dashboard.spec.ts instead.
    await page.route("**/api/health/example-store", async (route) => {
      await route.fulfill({ json: { reachable: true } });
    });
  });

  // The one project option no screenshot can vouch for: whether the context
  // actually asked for reduced motion. The project sets it under
  // `use.contextOptions`, which @playwright/test 1.63 reads as the default of
  // its top-level `reducedMotion` option, so both spellings type-check and a
  // misspelt key is what `satisfies PlaywrightTestProject["use"]` turns into
  // a compile error. This test covers what the type cannot: whether
  // Playwright DELIVERED the option to the context. Nothing else in this file
  // can see it: every shot looks identical either way, which is exactly why
  // the config was wrong for so long (#216).
  test("the project runs with prefers-reduced-motion: reduce", async ({
    page,
    browser,
  }) => {
    // The controls run FIRST, and the order is the point: once both have
    // held, a failure on the project's own page can only mean `use` did not
    // carry the option — not that the query is broken, not that this
    // Chromium build ignores the preference.
    //
    // Each control passes `reducedMotion` EXPLICITLY, and that is not
    // incidental. Measured: a context that OMITS the key inherits this
    // project's `reduce` and answers true, so `browser.newContext()` is not
    // the clean slate it looks like — only a key that is actually present
    // overrides. Spelling "no-preference" out keeps the negative case a real
    // negative instead of a lucky one.
    for (const [reducedMotion, expected] of [
      ["no-preference", false],
      ["reduce", true],
    ] as const) {
      const control = await browser.newContext({ reducedMotion });
      try {
        expect(await prefersReducedMotion(await control.newPage())).toBe(
          expected,
        );
      } finally {
        await control.close();
      }
    }

    await page.goto("/");
    expect(await prefersReducedMotion(page)).toBe(true);
  });

  // The other pinned option no screenshot can vouch for, and the one that
  // decides what every timestamp in the shots below SAYS once the frozen
  // clock has decided which instant they are about. It is a PAIR of pins:
  // `timezoneId` on the project for the browser, `TZ` in that project's
  // webServer env for the server (playwright.config.ts). Before them the
  // committed baselines were per-shell as well as per-platform, and the
  // failure that reveals it is a pixel count on the payments table with
  // nothing in it naming a timezone (#379).
  test("the project renders UTC, in the browser and on the server", async ({
    page,
    browser,
  }) => {
    // The control runs first, for the reason the reduced-motion test gives:
    // once a context that ASKS for another zone has answered it, a pass below
    // can only mean the project delivered UTC, not that the query is blind.
    // It passes the key explicitly because a context that omits it inherits
    // the project's own value.
    const control = await browser.newContext({
      timezoneId: "Australia/Sydney",
    });
    try {
      const other = await control.newPage();
      expect(
        await other.evaluate(
          () => Intl.DateTimeFormat().resolvedOptions().timeZone,
        ),
      ).toBe("Australia/Sydney");
    } finally {
      await control.close();
    }

    await page.goto("/dashboard/payments");
    expect(
      await page.evaluate(
        () => Intl.DateTimeFormat().resolvedOptions().timeZone,
      ),
      "the browser is not on UTC, so every timestamp in these baselines is " +
        "this machine's timezone rather than the project's `timezoneId`",
    ).toBe("UTC");

    // Then the SERVER half, which nothing in the page can report directly.
    // The payments table is a client component
    // (components/dashboard/payments-client.tsx), so each date is formatted
    // twice: once into the HTML the fetch below receives, and again during
    // hydration. Measured with the server pin removed and the browser on
    // UTC: the HTML says "03:23 PM" where the DOM ends up saying "02:23 PM",
    // the page throws React error #418 (a text hydration mismatch), and the
    // hydrated string is the one a screenshot keeps — so an unpinned server
    // is invisible to every other test in this file.
    //
    // The witness is the STORE, not the DOM. Comparing the served HTML
    // against what the page currently shows would pass on a pre-hydration
    // read, where the two are the same bytes by construction; comparing both
    // against the instant the store holds cannot.
    //
    // How discriminating that instant is depends on a constant in another
    // file, so name it here: the newest row is a June capture only because
    // FROZEN_NOW is 2026-03-17, which is EARLIER than the seed's fixed June
    // rows, so `refreshSampleTimestamps` computes a backwards shift and
    // leaves them alone (lib/sample-freshness.ts:200, which only re-bases
    // forward once a dataset is stale). Move the frozen clock past
    // 2026-06-14T14:23:01Z and the re-base drags the whole seed onto the
    // clock's month instead, so a winter clock would put these rows in GMT,
    // where a Europe/London server prints what UTC prints and this
    // assertion stops noticing it. That costs nothing in pixels — a zone
    // that renders every string UTC renders produces the same screenshot —
    // and every zone with a non-zero offset at the instant, which is the
    // failure this file was written for, still fails here.
    const figures = await readStoreFigures();
    const at = new Date(figures.leadPayment.createdAt);
    const expected = `${UTC_DATE.format(at)}, ${UTC_TIME.format(at)}`.replace(
      /[\u202f\u00a0]/g,
      " ",
    );

    // The browser's render, which also keeps `expected` honest: a drift
    // between the shape built above and the one lib/format.ts prints fails
    // here, naming both strings, rather than silently weakening the HTML
    // assertion below.
    const table = page.getByRole("table").first();
    await expect(
      table,
      `the store's newest row is ${figures.leadPayment.createdAt}, which ` +
        `reads "${expected}" in UTC, and the table does not show it`,
    ).toContainText(expected);

    // Asserted on the boolean: `toContain` against a whole document prints
    // the document.
    const html = await (await page.request.get("/dashboard/payments")).text();
    expect(
      html.includes(expected),
      `the server did not render "${expected}" for ` +
        `${figures.leadPayment.createdAt}, so its timezone is not the ` +
        `browser's UTC`,
    ).toBe(true);
  });

  // The third pin no screenshot can vouch for, beside reduced motion and the
  // timezone: whether the browser CLOCK the beforeEach set is the one the page
  // actually believes. Asserted on what the PAGE reports, not on what the
  // config passed, so a future chat deleting the beforeEach fails HERE rather
  // than drifting the journeys-empty baseline a day later (#481, #379's
  // lesson). It also proves every item the feed will show sits BEFORE the pin,
  // across all three of its sources, so no row renders a negative "ago" (#487):
  // the server clock is deliberately BEFORE the seed (see the UTC test above),
  // so a shared pin would date the feed forward.
  test("the project pins the browser clock ahead of the seed", async ({
    page,
  }) => {
    const pinned = await visualBrowserNow();
    await page.goto("/dashboard");
    expect(
      await page.evaluate(() => Date.now()),
      "the browser clock the beforeEach set was not delivered to the page, " +
        "so the activity feed reads the real wall clock and drifts (#481)",
    ).toBe(pinned);

    // Every item the feed will show must sit BEFORE the pin, across all three
    // of its sources (payments, webhooks, subscribers), or that row renders a
    // non-positive "ago" (#487). Asserted on the feed's own answer, because the
    // pin's own derivation cannot fail against itself.
    const res = await page.request.get("/api/paypal-emulator/activity");
    expect(res.status()).toBe(200);
    const feed = (await res.json()) as { items: Array<{ timestamp: string }> };
    expect(feed.items.length).toBeGreaterThan(0);
    expect(
      feed.items
        .map((item) => item.timestamp)
        .filter((ts) => new Date(ts).getTime() >= pinned),
      "these activity items are at or after the pinned clock, so the feed " +
        "would render a non-positive age for them",
    ).toEqual([]);
  });

  test("the landing page", async ({ page }) => {
    await page.goto("/");
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "The local developer dashboard for your PayPal integration",
      }),
    ).toBeVisible();
    await settled(page);

    // The viewport, not the whole page. Below the fold this page mounts the
    // mode flow diagram — a client-only React Flow canvas (`ssr: false`)
    // that lays itself out after hydration, re-fits its viewport and, with
    // autoplay, cycles modes. Measured over three runs, a full-page shot of
    // it never produced two identical screenshots even with the canvas
    // masked, because its arrival also changes the page's height. So this
    // shot is the hero: the nav, the headline, the CTAs and the quick-start
    // block, which is the part of the landing page that is supposed to hold
    // still. The diagram's own behaviour is covered functionally by
    // e2e/landing.spec.ts, where an assertion can wait for it.
    await shot("landing.png", page);
  });

  test("the dashboard overview", async ({ page }) => {
    // The first session card (#1027) is dismissed through its own control,
    // then the page reloaded, so this baseline stays the figures' and the
    // toast the dismissal raises is not in it. Not conditional: this server's
    // data dir is wiped on boot, so a first visit always has the card, and a
    // run that found it missing would be photographing some other state.
    await page.goto("/dashboard");
    const firstSession = page.getByRole("region", { name: "First session" });
    const dismiss = firstSession.getByRole("button", {
      name: "Hide this card",
    });
    await expect(dismiss).toHaveAttribute("data-hydrated", "true");
    await dismiss.click();
    await expect(firstSession).toHaveCount(0);
    await page.reload();
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1 })).toBeVisible();
    await settled(page);

    // ── The dataset, checked before it is photographed ───────────────────
    //
    // A screenshot comparison answers "the same as last time?", never "is
    // this right?". Both questions were needed here: the baseline this test
    // used to pass against was a render of the pre-sync FALLBACK, and it
    // stayed green for a whole PR because nothing in the file could tell the
    // fabricated headline from the seeded one (#274). These assertions are
    // that missing opinion, and they run first so a wrong dataset fails by
    // naming the number rather than by printing a pixel diff.
    //
    // The scope chip is the tell that made the bad baseline readable at a
    // glance: it is derived from `sync_meta` while the cards below it are
    // derived from the rows, so the two disagreeing — "No payment data yet"
    // above $24,863.50 — is a contradiction no real state can produce. Assert
    // it names the sample dataset and the contradiction cannot survive: the
    // empty-scope wording fails here, and fallback figures fail the cards.
    await expect(
      main.locator("p", { hasText: /^Revenue & payments:/ }),
      "the scope chip disagrees with the cards below it: it is read from " +
        "sync_meta and the cards from the rows, so an empty-store chip beside " +
        "non-zero revenue means the page was rendered before the offline " +
        "seed landed (see instrumentation.ts)",
    ).toHaveText(SEEDED_SCOPE_CHIP);

    // Then the cards, each against the store's own answer. The Gross Revenue
    // LABEL comes first because it names the SHAPE of the data rather than a
    // value: the currency is only spelled out when more than one is present
    // (app/dashboard/page.tsx), so the fabricated single-currency fallback
    // fails here before a number is compared.
    const figures = await readStoreFigures();
    const [leadCurrency, ...otherCurrencies] = figures.revenue;
    if (!leadCurrency) {
      throw new Error(`${VISUAL_DATA_DIR}/offline.db totals no currencies`);
    }
    const revenueLabel =
      figures.revenue.length > 1
        ? `Gross Revenue (${leadCurrency.currency})`
        : "Gross Revenue";
    await expect(
      main.getByText(revenueLabel, { exact: true }),
      `the Gross Revenue card should be labelled "${revenueLabel}": it names ` +
        `its currency only when the store holds more than one, and this ` +
        `store holds ${figures.revenue.length}`,
    ).toBeVisible();

    await expect(
      statValue(main, revenueLabel),
      "gross revenue does not match the rows in the store",
    ).toHaveText(fmtCurrency(leadCurrency.gross, leadCurrency.currency));

    // The other currencies are listed in the card's subtitle, never summed
    // into the headline — so their presence is the second half of the
    // multi-currency claim the label makes.
    for (const { currency, gross } of otherCurrencies) {
      await expect(
        main,
        `the ${currency} total from the store is missing from the page`,
      ).toContainText(fmtCurrency(gross, currency));
    }

    await expect(
      statValue(main, "Completed Payments"),
      "the completed-payment count does not match the rows in the store",
    ).toHaveText(figures.completedPayments.toLocaleString());
    await expect(
      statValue(main, "Active Subscriptions"),
      "the active-subscription count does not match the subscribers in the " +
        "store",
    ).toHaveText(figures.activeSubscriptions.toLocaleString());

    // And the rows themselves came from the store, in the store's order.
    //
    // The fallback answers `mockPayments.slice(0, 5)` — ARRAY order, which
    // leads with the two Transaction Search reporting rows — while the store
    // answers `created_at DESC`. That is the difference the two renders show,
    // so the leading row is where it is visible.
    const firstRecent = main
      .getByRole("heading", { name: "Recent Payments" })
      .locator("xpath=ancestor::div[1]/following-sibling::ul[1]")
      .getByRole("listitem")
      .first();
    for (const text of [
      figures.leadPayment.paypalId,
      figures.leadPayment.customer,
      fmtCurrency(figures.leadPayment.amount, figures.leadPayment.currency),
    ]) {
      await expect(
        firstRecent,
        "Recent Payments is not led by the newest row in the store, so the " +
          "list was served from the static fallback array",
      ).toContainText(text);
    }

    // Last, the dataset's IDENTITY: agreeing numbers prove the page reads the
    // store, not that the store holds the right thing. The offline seed's
    // newest payment is the sample capture dated 2026-06-14, which is later
    // than this server's frozen clock and therefore leads for good. A store
    // filled by anything else — a sync, a spec that created an order on this
    // server — fails here.
    expect(
      figures.leadPayment,
      "the newest payment in the store is not the offline sample capture, so " +
        "this server's data is not the untouched seed",
    ).toMatchObject({
      paypalId: SAMPLE_ORDERS.chenCaptured,
      customer: SAMPLE_EMAILS.chen,
    });

    // ── The baseline this is compared against ────────────────────────────
    //
    // Retaken at #1071 for a layout change: each Recent Payments row is a
    // two-line grid now, the id beside the amount and the customer beside
    // the status. The shot ends at the first row's top edge, which catches
    // the top of two things that moved: the status badge dropped to the
    // second line and left the strip, and the amount, which used to be
    // centred across the whole row, rose to the first line and entered it.
    //
    // Retaken at #578 for a content change: the Handler Acceptance figure
    // changed from a dash to "Not measured". The md5s below identify the #432
    // render and no longer match this file.
    //
    // Regenerated at #432. The committed one was reproducible by no
    // configuration this machine can launch, and what stopped reproducing
    // it is NOT identified — so read the window below before concluding
    // anything from a two-pixel failure on this shot.
    //
    // WHAT IS ESTABLISHED. The render did not move: this same test fails at
    // 4a7458c, the commit that WROTE the old baseline (#399), with output
    // byte-identical to the tip's — md5 558aaf98 both times, against the old
    // baseline's dfd0d42f — and the baseline blob is the same git object at
    // both commits. No repository change is implicated either:
    // app/globals.css, app/layout.tsx, next.config.ts and package-lock.json
    // are untouched between those commits, as are app/dashboard/** and
    // lib/format.ts, and none of the changed files under components/dashboard
    // is in the import closure of app/dashboard/page.tsx.
    //
    // THE WINDOW, which is hours and not history. The old baseline was GREEN
    // in step 10 twice on 2026-09-15: at 3e67136 (#423, merged 09:04Z, step
    // 10 "563 passed in 5.3m") and again at 9f87365 (#429, merged 10:46Z,
    // "All 11 gates passed for 9f87365"). It then failed on a clean tree at
    // 17:10Z the same day with no repository change in between. So this
    // machine accepted dfd0d42f at 10:46Z and refused it by 17:10Z. One
    // dated machine event sits in that window: a reboot at 11:27Z
    // (`sysctl -n kern.boottime`), 41 minutes after the last green gate.
    // That is a fact inside the window and NOT a cause — kern.boottime
    // reports only the most recent boot, and nothing measured here ties a
    // reboot to glyph rasterization. What follows from it is the part worth
    // keeping: if the trigger recurs or reverses, this baseline flips back
    // and the failure looks exactly like #432 did. Read this block first
    // instead of re-deriving it, and if the trigger is ever found — a system
    // update, a font cache, a display or colour-profile change — this is the
    // line it gets written on.
    //
    // WHAT THE LAUNCH CANNOT EXPLAIN. One run per configuration, each md5
    // the render's own, taken with --update-snapshots=all rather than
    // inferred from pass or fail. Everything Playwright can set from inside
    // a launch:
    //
    //   558aaf98  default, i.e. chromium_headless_shell-1234
    //   558aaf98  that same shell at revisions 1228 and 1217
    //   558aaf98  --disable-gpu
    //   558aaf98  --disable-lcd-text
    //   558aaf98  --font-render-hinting=none
    //   558aaf98  --disable-font-subpixel-positioning
    //   558aaf98  --disable-skia-runtime-opts
    //   558aaf98  PLAYWRIGHT_LEGACY_SCREENSHOT=1
    //   558aaf98  --disable-features=CDPScreenshotNewSurface
    //   558aaf98  --force-device-scale-factor=1
    //   558aaf98  --window-position=0,0
    //   558aaf98  --force-color-profile=srgb re-applied, and REMOVED
    //   558aaf98  --force-color-profile=display-p3
    //   558aaf98  -AppleFontSmoothing 0, 1, 2, 3, and an inert -key pair
    //   a0c0f107  --force-color-profile=generic-rgb    (4 px over threshold)
    //   5fe87edd  --force-device-scale-factor=2      (980 px over threshold)
    //   e6470aee  chromium-1234, the full browser in new headless mode
    //   e6470aee  that full browser at 1228 and 1217, and with -AppleFontSmoothing 0
    //   67b6f29c  headed                             (969 px over threshold)
    //   66b4ba4e  `next dev` instead of `next start`  (35 px over threshold)
    //
    // None of them is dfd0d42f. Two things follow, and the second one is
    // narrower than it looks. A baseline is never updated from a dev server
    // or from a headed run: those are different images of the same page, not
    // the same image.
    //
    // And host font smoothing is EXPECTED not to matter on this page,
    // because app/layout.tsx:23 renders <body className="... antialiased">
    // and Tailwind defines `antialiased` as -webkit-font-smoothing:
    // antialiased plus -moz-osx-font-smoothing: grayscale, which asks for
    // greyscale antialiasing, and nothing under app/ or components/
    // overrides it. That is an expectation from the CSS, NOT a conclusion
    // from the rows above, and the two must not be welded together: what
    // those rows show is that an NSUserDefaults ARGUMENT-domain pair changes
    // nothing, and four values byte-identical to the control is equally what
    // you would see if the pair never reached the rasterizer at all. Nothing
    // here shows CoreGraphics or Skia inside the renderer reading that
    // domain. So the PERSISTED AppleFontSmoothing preference is UNTESTED,
    // which means the rows above do NOT close the 11:27Z hypothesis. Not
    // because a reboot could have changed that preference — it could not,
    // since a persisted default lives in ~/Library/Preferences and survives
    // a reboot by definition — but because of what a reboot does do: it
    // restarts every process, so anything read once at process start is
    // re-read, and it is the moment a pending system update lands. Nothing
    // here measured the host after either. For the record the key is absent
    // from both the user and the per-host domain today (`defaults read -g
    // AppleFontSmoothing` and the -currentHost form both report no such
    // key), which is consistent with a value having existed and been
    // removed, and equally consistent with there never having been one.
    //
    // (Why the pair had to go in the awkward way: Playwright refuses it in
    // launchOptions.args with "Arguments can not specify page to be opened",
    // so it reached the browser through a wrapper script passed as
    // executablePath, with an inert -key pair as the control. An earlier
    // screening pass reported it as a PASS, wrongly: the harness had split
    // arguments on a comma, so the pair became positional, and a helper read
    // the missing actual PNG as a pass. Re-measured with that fixed. Testing
    // the persisted preference would mean `defaults write` against this
    // machine, which is shared state and not ours to change.)
    //
    // THE DRIFT REACHES ALL SIX SHOTS, which is what makes the next trip
    // recognisable. --update-snapshots=all rewrites every darwin baseline in
    // this file. Raw differing pixels and max per-channel delta against the
    // committed bytes, measured at 17b5b39:
    //
    //   landing              1968 /  921600   max 67
    //   payments-table       1473 / 1855260   max 39
    //   webhook-drawer       1346 /  345600   max 48
    //   docs                12649 / 3166720   max 55
    //   test-lab             3608 / 1113600   max 48
    //   dashboard-overview      0 / 1113600   max  0   (regenerated here)
    //
    // Only this one crossed the comparator, and raw delta is NOT the
    // comparator's metric: `landing` carries a 67 of its own and passes.
    // There are TWO reasons a differing pixel does not count, and this file
    // should not guess which applies. toHaveScreenshot calls pixelmatch with
    // `threshold` alone (playwright-core coreBundle.js, the pixelmatch
    // branch), so pixelmatch's own `includeAA: false` default is in force:
    // a pixel counts only if its YIQ delta exceeds 35215 * threshold^2 AND
    // `antialiased()` classifies it as anti-aliasing in NEITHER image. So a
    // 67 passes either by landing inside that YIQ bound — which a 67 on one
    // channel of a coloured pixel does, while a 67 on all three channels of
    // a grey one does not, which is how the Overview's two came to fail — or
    // by being excluded as anti-aliasing. So those numbers are a
    // fingerprint of the drift's size, never a prediction of which shot goes
    // next. The five keep their committed bytes deliberately — a regen of a
    // passing baseline has no failing measurement behind it — and if one of
    // them crosses later it is this same drift, and it gets its own issue
    // rather than a bulk update.
    //
    // WHY THE BINARY IS NOT PINNED, though naming it was the obvious move.
    // Playwright installs two (`npx playwright install chromium`,
    // CONTRIBUTING.md, brings down both) and a headless chromium project
    // launches the SHELL unless a channel says otherwise; "chromium" is the
    // documented opt-in to new headless mode
    // (node_modules/playwright/types/test.d.ts, on `channel`). The variance
    // is LIVE, and bigger than it looks: 558aaf98 and e6470aee differ on
    // 105391 of 1113600 pixels with a max per-channel delta of 83. What is
    // absent is variance the COMPARATOR COUNTS: both pass against this
    // baseline, none of those 105391 pixels counted, either inside
    // `threshold` or excluded as anti-aliasing. Which bucket each falls in
    // is not measured, and a max delta of 83 on a grey pixel would be well
    // over the bound, so assume the second bucket carries some of them.
    // And the pin costs something today: with
    // `channel: "chromium-headless-shell"`, --headed renders 558aaf98, the
    // headless image, with no window and no error, against 67b6f29c without
    // it. A pin that makes the one flag you reach for when a shot moves lie
    // about what it did is worse than no pin. Anyone who later adds
    // `channel: "chromium"` for unrelated reasons is running against a
    // baseline written by the other binary with that 105391-pixel margin,
    // and that is the number to re-measure at the time.
    //
    // No `maxDiffPixels` and no loosened `threshold` came with any of this:
    // the allowance is still Playwright's default of zero, so the next real
    // two-pixel regression on this card fails exactly the way this one did.
    await shot("dashboard-overview.png", page, { fullPage: true });
  });

  test("the payments table", async ({ page }) => {
    await page.goto("/dashboard/payments");
    const table = page.getByRole("table").first();
    await expect(table).toBeVisible();
    await settled(page);

    // The table alone, not the whole page: this shot is about the row layout,
    // the status chips and the money column.
    await shot("payments-table.png", table);
  });

  test("the webhook payload drawer", async ({ page }) => {
    await page.goto(
      `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`,
    );
    const drawer = page.getByRole("dialog", { name: /Webhook event/ });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText(SAMPLE_EVENTS.captureCompleted);
    await settled(page);

    await shot("webhook-drawer.png", drawer);
  });

  test("reduced motion keeps drawer and toolbar feedback static", async ({
    page,
  }) => {
    await page.goto(
      `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`,
    );
    expect(await prefersReducedMotion(page)).toBe(true);

    const drawer = page.getByRole("dialog", { name: /Webhook event/ });
    const toolbarChip = page.locator(".toolbar-chip:visible").first();
    await expect(drawer).toBeVisible();
    // The drawer is server-rendered visible, but its Escape listener is
    // attached by a mount effect (payload-drawer.tsx), so a press before
    // hydration goes nowhere (#1055). The event id only renders once the
    // sibling fetch effect from that same commit has resolved, so seeing it
    // proves the listener is live, the same gate the drawer shot above uses.
    await expect(drawer).toContainText(SAMPLE_EVENTS.captureCompleted);
    await expect(toolbarChip).toBeVisible();

    const drawerAnimations = await drawer.evaluate(
      (panel) => panel.getAnimations().length,
    );
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await toolbarChip.hover();

    const toolbarMotion = await toolbarChip.evaluate((chip) => {
      const transformTransitions = chip
        .getAnimations()
        .filter(
          (animation) =>
            animation instanceof CSSTransition &&
            animation.transitionProperty === "transform",
        );
      return {
        transform: getComputedStyle(chip).transform,
        transformTransitions: transformTransitions.length,
      };
    });

    expect(drawerAnimations).toBe(0);
    expect(toolbarMotion).toEqual({
      transform: "none",
      transformTransitions: 0,
    });
  });

  test("the docs", async ({ page }) => {
    await page.goto("/docs");
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    await settled(page);

    await shot("docs.png", page, { fullPage: true });
  });

  test("the Test Lab", async ({ page }) => {
    await page.goto("/dashboard/sandbox");
    await expect(
      page.getByRole("main").getByRole("heading", { level: 1 }),
    ).toHaveText("Test Lab");
    await settled(page);

    // The target card prints the recording proxy's URL, port included, and
    // the port is E2E_PORT-derived — so a baseline taken on one port fails on
    // another by exactly the digits that differ. Mask that one <code>: it is
    // monospace, so the mask covers the same box whatever the digits are and
    // nothing to its right moves.
    await shot("test-lab.png", page, {
      fullPage: true,
      mask: [page.getByTestId("test-lab-target").locator("code")],
    });
  });

  // ── The recorded-journey surface (#444, #448, #453) ────────────────
  //
  // Two stable states: the empty recordings history with its separate
  // illustrative examples, and the source chooser. Both are read-only renders
  // of a PayPal Emulator that has recorded nothing. The example data is static and
  // never changes the database count guarded below.
  //
  // WHY THE TWO STATES THAT CARRY EVIDENCE — a live recording and a saved
  // journey — ARE NOT HERE. Not because their ids and times could not be
  // held still. Measured, both could:
  //
  //   IDS ARE FIXED WIDTH. The emulator mints `ORD-${randomId(6)}`
  //   (lib/emulator/handlers/orders.ts:480) and derives CAP-/AUTH-/REF- from
  //   that same suffix, and every place a journey prints one is `font-mono`
  //   (the trace's resource chips and the step panel's evidence table), so a
  //   mask covers the same box whatever the six characters are. The Test Lab
  //   shot above already leans on exactly that for its port.
  //
  //   TIMES ARE FROZEN, not merely maskable. Every instant a journey renders
  //   comes from `Date.now()` inside this server, and this is the one server
  //   with a frozen clock (PAYPAL_EMULATOR_FROZEN_NOW, e2e/support/frozen-clock.cjs),
  //   so a whole recording happens at one instant: every trace row's `at` is
  //   "0 ms", every duration is absent, and no gap reaches the 1500 ms that
  //   draws a waiting band (WAIT_ROW_THRESHOLD_MS).
  //
  // What rules them out is the DATA DIR. A recording is only evidence if a
  // real create, approve and capture went through the proxy, and the
  // emulator writes a payment row for each (`insertPayment(order,
  // "emulator")`, lib/emulator/handlers/orders.ts:491) into
  // .paypal-emulator-e2e/visual/offline.db — the seed the Overview and payments shots
  // above are OF. Measured against that file:
  //
  //   synced_transactions   21 rows, every one source = emulator
  //   USD COMPLETED          8 rows, 1028.98 gross
  //   payments page size    50 (app/dashboard/payments/page.tsx:16)
  //
  // So one recorded checkout takes the payments table from 21 rows to 22 on
  // its only page, which fails as a screenshot SIZE mismatch rather than as
  // a pixel diff, and takes the Overview's Completed Payments from 8 to 9
  // and its USD gross from 1028.98 to 1112.98 for an 84.00 capture. Two
  // committed baselines move, so an evidence-bearing journey cannot be
  // photographed on this server at all.
  //
  // The gate on those two states is therefore not a screenshot: axe runs on
  // the live recording and on a saved journey in
  // e2e/journey-recording.spec.ts, whose server is allowed to record, and
  // the trace's table equivalent is asserted in
  // tests/component/journey-trace-table.test.tsx.

  test("the empty recordings and separate example journeys", async ({
    page,
  }) => {
    expect(
      await countJourneys(),
      "this server has recorded a journey, so neither this shot nor the " +
        "Overview and payments shots above are of the untouched seed",
    ).toBe(0);

    // The dashboard scrolls its main region inside the viewport, so a 900px
    // page shot only captures the first example row. This taller fixed
    // viewport keeps all three examples and the empty recordings panel in one
    // comparable baseline.
    await page.setViewportSize({ width: 1280, height: 1400 });

    await page.goto("/dashboard/journeys");
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1 })).toHaveText(
      "Journeys",
    );
    await expect(
      main.getByRole("heading", { name: "No journeys recorded yet" }),
    ).toBeVisible();
    await expect(
      main.getByRole("heading", { name: "Example journeys" }),
    ).toBeVisible();
    await expect(
      main.getByRole("link").filter({ hasText: "Illustrative example" }),
    ).toHaveCount(3);
    await settled(page);

    await shot("journeys-empty.png", page, { fullPage: true });
  });

  test("the journey source chooser", async ({ page }) => {
    expect(
      await countJourneys(),
      "this server has an open or saved recording, so the record page " +
        "renders the guide rather than the chooser",
    ).toBe(0);

    await page.goto("/dashboard/journeys/record");
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1 })).toHaveText(
      "Record a journey",
    );
    // Both states of this route answer to that one h1, so the control is
    // what says which of them is on screen.
    await expect(
      page.getByRole("button", { name: "Start recording" }),
    ).toBeVisible();
    // And the target sentence, which this shot is as much about as the three
    // source cards: it names what a session opened now would record against,
    // read on the server as the page rendered, and this server is offline.
    await expect(
      page.getByText("PayPal Emulator will record against the local emulator", {
        exact: false,
      }),
    ).toBeVisible();
    await settled(page);

    // No mask: the chooser prints no port, no id and no time. The one place
    // this surface shows the proxy base is the snippet on the LIVE guide
    // (components/dashboard/journey-recording.tsx), which is not this state.
    await shot("journey-chooser.png", page, { fullPage: true });
  });

  // The one reduced-motion affordance no screenshot can vouch for, for the
  // reason the file header gives: toHaveScreenshot disables animations before
  // it captures, so a still is identical whether the marching-dash edges are
  // suppressed or not. The witness is document.getAnimations(), asserted on
  // the DECISION (React Flow's `dashdraw`, count zero) rather than on any
  // pixel or message. This began running under prefers-reduced-motion only
  // once #216 fixed the project's `reducedMotion` key; with it live, the
  // globals.css override was found to be losing the cascade to React Flow's
  // own rule and four edges animated anyway (#252).
  test("reduced motion stops the diagram's marching-dash edges, no-preference runs them", async ({
    page,
    browser,
    baseURL,
  }) => {
    // The four active edges the diagram draws in its initial offline mode.
    // They are in the DOM under BOTH preferences; only whether `dashdraw`
    // runs on them differs. Asserting they are PRESENT first is what makes
    // "zero animations" mean "suppressed" rather than "not mounted yet".
    const activePaths = ".react-flow__edge.animated path.react-flow__edge-path";

    // The project pins reduce (playwright.config.ts). Pin the MODE too, by
    // selecting Offline: it both stops the autoplay cycle and fixes the
    // active-edge set at the deterministic four the issue measured, rather
    // than whatever mode the cycle last advanced to.
    await page.goto("/");
    await page
      .getByRole("button", { name: "Offline · no credentials" })
      .click();
    expect(
      await prefersReducedMotion(page),
      "the visual project did not deliver reduced motion, so a zero count " +
        "below would prove nothing",
    ).toBe(true);
    await expect(page.locator(activePaths)).toHaveCount(4);
    expect(
      await dashdrawAnimations(page),
      "reduced motion is set and the four edges are mounted, but React " +
        "Flow's marching-dash animation is still running on them",
    ).toEqual([]);

    // The control, and it is not optional: the SAME diagram in a context that
    // asks for no reduced motion must run all four, or "zero under reduce" is
    // indistinguishable from a query that names nothing. `reducedMotion` is
    // passed EXPLICITLY because a context that omits it inherits this
    // project's `reduce` (measured in #216). `baseURL` IS inherited by a
    // hand-made context (playwright/lib/index.js:127-131 and :332-333, the
    // same route `reducedMotion` takes); it is passed anyway so the context's
    // target is readable at the call site rather than two files away.
    const control = await browser.newContext({
      reducedMotion: "no-preference",
      baseURL,
    });
    try {
      const other = await control.newPage();
      await other.goto("/");
      await other
        .getByRole("button", { name: "Offline · no credentials" })
        .click();
      expect(await prefersReducedMotion(other)).toBe(false);
      await expect(other.locator(activePaths)).toHaveCount(4);
      // Belt and braces: `getAnimations()` applies pending style before it
      // answers (Web Animations Level 1), so a single read should already see
      // a just-painted edge's animation. The poll costs nothing and removes
      // the question; no race was ever measured here. Under reduce there is
      // nothing to wait for, so that half reads once.
      await expect
        .poll(() => dashdrawAnimations(other), {
          message:
            "no reduced-motion preference, so all four edges should be " +
            "marching",
        })
        .toEqual(["running", "running", "running", "running"]);
    } finally {
      await control.close();
    }
  });
});
