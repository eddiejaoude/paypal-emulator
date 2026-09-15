import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { test, expect } from "./support/coverage-fixture";
import { SAMPLE_EMAILS, SAMPLE_EVENTS, SAMPLE_ORDERS } from "@/lib/sample-ids";
import { fmtCurrency } from "@/lib/format";
import type { Locator, Page } from "@playwright/test";

/**
 * Visual regression on the surfaces that are supposed to hold still (#73
 * Part 3): the landing page, the dashboard overview, the payments table, the
 * webhook payload drawer, the docs, and the Test Lab.
 *
 * Determinism comes from the server, not from tolerances. This project runs
 * against its own Studio (port BASE-12) with a FROZEN clock, so the seeded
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
 * each set is answerable to. On a machine with no baselines for its own
 * platform the guard below refuses to run rather than manufacture them.
 *
 * What is deliberately NOT here: anything mid-animation or mid-fetch. Each
 * shot waits for the content it is about, and the toast host is empty on a
 * page nobody has acted on.
 */

// `colorScheme` and `reducedMotion` are pinned on the project itself
// (playwright.config.ts) rather than in this file, beside the frozen clock,
// at DIFFERENT depths — `colorScheme` under `use`, `reducedMotion` under
// `use.contextOptions`, which is the only place @playwright/test 1.62 reads
// it from. Neither is what holds these six shots still: `toHaveScreenshot`
// defaults to `animations: "disabled"`, so the matcher has already dealt
// with every CSS animation in frame before it compares a byte. Measured —
// these baselines were taken under the flat spelling, i.e. with the
// preference never applied, and they are byte-identical with it applied.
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
const PLATFORM = process.env.STUDIO_E2E_VISUAL_PLATFORM || process.platform;

/**
 * Whether any `*-visual-<platform>.png` baseline is committed. `-visual-` is
 * the project name Playwright puts in the default snapshot path, and this spec
 * only runs under that project.
 */
const HAS_BASELINES =
  existsSync(SNAPSHOT_DIR) &&
  readdirSync(SNAPSHOT_DIR).some((f) => f.endsWith(`-visual-${PLATFORM}.png`));

/**
 * On CI with no baselines for the runner's platform every screenshot
 * assertion WRITES its expectation to disk and fails: six failures that read
 * like a visual regression, and one Playwright release away from passing on a
 * retry against the file the first attempt just wrote (#175). The project
 * pins `retries: 0` so a comparison is never re-asked; this skip is the other
 * half, so such a platform reports "skipped, and here is why" rather than
 * either outcome.
 *
 * Locally (no CI) the miss is left to fail loudly: that is a machine where
 * the baselines can actually be generated, and the failure names the command.
 */
const SKIP_REASON =
  `visual: no *-visual-${PLATFORM}.png baselines are committed in ` +
  `e2e/visual.spec.ts-snapshots — skipping the visual project on CI rather ` +
  `than comparing each screenshot against one this run wrote itself (#175). ` +
  `Take baselines on ${PLATFORM} (CONTRIBUTING.md) to enable it.`;

if (process.env.CI && !HAS_BASELINES) {
  // The reason belongs in the run log as well as the report: a skipped project
  // is invisible in a CI summary that only counts failures.
  console.log(SKIP_REASON);
}

test.skip(!!process.env.CI && !HAS_BASELINES, SKIP_REASON);

/**
 * Wait for the page to be visually settled: fonts loaded (a fallback face
 * shifts every line of text) and no pending network.
 */
async function settled(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready);
}

/** Whether this page's context asked the CSS engine for reduced motion. */
function prefersReducedMotion(page: Page): Promise<boolean> {
  return page.evaluate(
    () => matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
}

/**
 * "Jun 14, 2026, 02:23 PM" for an instant, in UTC whatever this process's
 * timezone is: the oracle the server half of the timezone test compares the
 * served HTML against (#379). Two skeletons rather than one combined
 * pattern, joined with ", " and with ICU's narrow no-break space normalised,
 * because that is the shape lib/format.ts produces and this must not be
 * lib/format.ts: `fmtDateTimeMedium` resolves the timezone of whatever
 * process calls it, which here is the test runner rather than Studio.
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
 * (playwright.config.ts). Read here for the same reason
 * e2e/webhook-verify.spec.ts reads its server's file: some claims are about
 * what Studio STORED, and the only witness to that is the store.
 */
const VISUAL_DATA_DIR = ".studio-visual";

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
 * The scope chip a freshly-seeded offline Studio prints. Transcribed rather
 * than imported: `paymentScopeLabel` lives in lib/dashboard-metrics, which
 * reaches `server-only` through lib/paypal-api.
 *
 * "loaded just now" holds whatever STUDIO_FROZEN_NOW is set to, because the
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

test.describe("Visual regression", () => {
  // The one project option no screenshot can vouch for: whether the context
  // actually asked for reduced motion. It is a browser CONTEXT option, so in
  // @playwright/test 1.62 it lives under `use.contextOptions`. Spelled
  // directly under `use` it is dropped on the floor, and the `satisfies
  // PlaywrightTestProject["use"]` now on that literal is what makes the
  // wrong spelling a compile error rather than a silent no-op. This test
  // covers what the type cannot: whether Playwright DELIVERED the option to
  // the context. Nothing else in this file can see it — the six shots look
  // identical either way, which is exactly why the config was wrong for so
  // long (#216).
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
  // decides what every timestamp in the six shots below SAYS once the frozen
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
    await expect(page).toHaveScreenshot("landing.png");
  });

  test("the dashboard overview", async ({ page }) => {
    await page.goto("/dashboard");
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
    // Regenerated at #432, because the committed one was reproducible by no
    // configuration this machine can launch. The measurement that settled
    // it, so the question does not have to be reopened: this same test fails
    // at 4a7458c — the commit that WROTE that baseline (#399) — with output
    // byte-identical to the tip's, md5 558aaf98 both times against the
    // baseline's dfd0d42f, and the baseline blob is the same git object at
    // both commits. The render never moved, so the environment that wrote
    // the file is simply gone. Seventeen configurations were measured one at
    // a time and none produced dfd0d42f: GPU off, LCD text off, hinting off,
    // font subpixel positioning off, the legacy screenshot path,
    // --force-device-scale-factor at 1 and 2, --window-position, and four
    // colour-profile states including removing Playwright's own
    // --force-color-profile=srgb.
    //
    // It is not only this shot, and that is the useful part:
    // `--update-snapshots=all` rewrites all SIX darwin baselines in this
    // file, so the drift reaches every one of them. The other five stay
    // inside `toHaveScreenshot`'s default threshold and this one does not,
    // which is the entire difference between a green gate and a push refused
    // at .husky/pre-push step 10.
    //
    // WHICH browser renders decides the bytes, and Playwright installs two:
    // `npx playwright install chromium` (CONTRIBUTING.md) brings down
    // chromium-1234 AND chromium_headless_shell-1234, and a headless
    // chromium project launches the SHELL unless a channel says otherwise —
    // "chromium" is the documented opt-in to new headless mode
    // (node_modules/playwright/types/test.d.ts, on `channel`). Measured
    // here: 558aaf98 from the shell, e6470aee from the full browser,
    // 67b6f29c headed at 969 pixels, and `next dev` a fourth image 35
    // pixels out. So a baseline is never updated from a dev server or from
    // a headed run. Revisions 1217, 1228 and 1234 each give those same
    // renders, so it is the binary and not the build.
    //
    // The binary is deliberately NOT pinned with `channel`, though naming it
    // was the obvious move: this baseline passes under BOTH binaries, so
    // there is no live variance left to remove, and the pin costs something
    // today. Measured: with `channel: "chromium-headless-shell"` the project
    // renders 558aaf98 under `--headed`, i.e. the flag is silently ignored,
    // no window and no error, against 67b6f29c without it. A pin that makes
    // the one flag you reach for when a shot moves lie about what it did is
    // worse than no pin at all.
    //
    // No `maxDiffPixels` and no loosened `threshold` came with any of this:
    // the allowance is still Playwright's default of zero, so the next real
    // two-pixel regression on this card fails exactly the way this one did.
    await expect(page).toHaveScreenshot("dashboard-overview.png", {
      fullPage: true,
    });
  });

  test("the payments table", async ({ page }) => {
    await page.goto("/dashboard/payments");
    const table = page.getByRole("table").first();
    await expect(table).toBeVisible();
    await settled(page);

    // The table alone, not the whole page: this shot is about the row layout,
    // the status chips and the money column.
    await expect(table).toHaveScreenshot("payments-table.png");
  });

  test("the webhook payload drawer", async ({ page }) => {
    await page.goto(
      `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`,
    );
    const drawer = page.getByRole("dialog", { name: /Webhook event/ });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText(SAMPLE_EVENTS.captureCompleted);
    await settled(page);

    await expect(drawer).toHaveScreenshot("webhook-drawer.png");
  });

  test("the docs", async ({ page }) => {
    await page.goto("/docs");
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    await settled(page);

    await expect(page).toHaveScreenshot("docs.png", { fullPage: true });
  });

  test("the Test Lab", async ({ page }) => {
    await page.goto("/dashboard/sandbox");
    await expect(
      page.getByRole("main").getByRole("heading", { level: 1 }),
    ).toHaveText("Test Lab");
    await settled(page);

    // The target card prints the emulator's own URL, port included, and the
    // port is E2E_PORT-derived — so a baseline taken on one port fails on
    // another by exactly the digits that differ. Mask that one <code>: it is
    // monospace, so the mask covers the same box whatever the digits are and
    // nothing to its right moves.
    await expect(page).toHaveScreenshot("test-lab.png", {
      fullPage: true,
      mask: [page.locator("code", { hasText: "/api/mock" })],
    });
  });
});
