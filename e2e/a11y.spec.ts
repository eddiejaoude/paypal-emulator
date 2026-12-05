import { test, expect } from "./support/coverage-fixture";
import { holdNavigation } from "./support/hold-navigation";
import {
  expectNoSeriousA11yViolations,
  expectNoViolationsOfRule,
  expectPageOutline,
  fitToViewport,
} from "./support/axe";
import { paintedContrast } from "./support/contrast";
import { waitForSoftNavigation } from "./support/navigation";
import { SETTINGS_TABS, settingsUrl } from "./support/settings";
import { expectKeyboardRefusalOnShortClientId } from "./support/add-sandbox-form";
import {
  MOCK,
  approvedSubscription,
  authed,
  createOrder,
  createSubscription,
} from "./support/api";
import {
  SAMPLE_DISPUTES,
  SAMPLE_EMAILS,
  SAMPLE_EVENTS,
  SAMPLE_INVOICES,
  SAMPLE_ORDERS,
  SAMPLE_PAYOUT_BATCHES,
  SAMPLE_SUBSCRIBERS,
} from "@/lib/sample-ids";
import { appPageRoutes } from "./support/routes";
import { openSimulateMenu } from "./support/simulate";
import { TEST_LAB_TABS } from "@/lib/test-lab";
import { WORKFLOW_FORMAT, WORKFLOW_VERSION } from "@/lib/workflow";

/**
 * The automated accessibility audit (#73 §2.8): axe over every surface PayPal Emulator
 * ships, failing on serious/critical violations.
 *
 * The routes come from the FILESYSTEM — the same walk over app/ that
 * scripts/check-docs.mjs audits internal links against, reached through
 * ./support/routes.ts because that module is ESM with an `import.meta` CLI
 * guard and Playwright compiles a spec's imports to CJS, which makes a
 * direct import a SyntaxError (the helper says so at more length; do not
 * "simplify" it back) — and not from the rendered navigation. They used to come from `nav a`, which sounds derived and is
 * not: a page nothing in the nav links to was silently absent from a suite
 * reporting an axe pass over "every route". /dashboard/settings hangs off the
 * sidebar FOOTER, so the busiest page in PayPal Emulator had never been audited once,
 * and a critical unlabelled input sat there behind that pass. A page added
 * under app/ is now audited whether or not anything links to it.
 * Interactive state gets its own audits. axe sees only what is on screen, so
 * a dialog that is closed is a dialog that was not audited. Query-parameter
 * states belong in a focused audit below, with an assertion that the requested
 * state is visible before axe runs; navigation alone does not prove the page
 * honored the query. Current query audits cover `?event=`, `?simulate=`,
 * composed `?q=&from=&to=`, `?op=`, and the Settings and Test Lab `?tab=`
 * strips. Interaction states are opened before their audits: the keyboard
 * shortcut overlay, command palette, sandbox switcher and sheet, Explorer
 * lists and dialogs, and the catalog's dirty diff (#413).
 */

/** Every static page route in app/, whether or not a nav links to it. */
const PAGE_ROUTES: string[] = appPageRoutes();

// `/dashboard/sandboxes` is discovered by this filesystem-derived list. Its
// initial local-only state is covered by the generic route audit below; the
// focused Sandboxes spec covers the action result states.

/**
 * The routes the generic loop cannot simply open, and where each is audited
 * instead. Keyed by route so an exemption for a page that no longer exists is
 * caught rather than carried.
 */
const AUDITED_ELSEWHERE: Record<string, string> = {
  // A buyer arrives from PayPal's approve link, which needs an order to
  // exist: audited below, against one this spec creates.
  "/approve": "audited below, on an order this spec creates",
  // Both throw on purpose, and both 404 on every server but the one that
  // sets PAYPAL_EMULATOR_E2E (lib/e2e-only.ts) — which is not this project's. The
  // boundaries they render are audited where they actually render, in
  // e2e/error-boundary.spec.ts.
  "/paypal-emulator-throw": "audited in e2e/error-boundary.spec.ts",
  "/dashboard/paypal-emulator-throw": "audited in e2e/error-boundary.spec.ts",
  // Renders a stored payload as markup to prove the CSP blocks it (#870),
  // and 404s here for the same reason as the throw routes. It is not UI: its
  // body is whatever hostile markup e2e/csp.spec.ts stored, so there is
  // nothing a user would read to audit.
  "/paypal-emulator-csp-probe":
    "not audited: test-only, renders a hostile payload (e2e/csp.spec.ts)",
};

test.describe("Accessibility", () => {
  test("the audited route list is the app's own, not a rendered menu", () => {
    // The guard on the derivation itself, because the failure mode was not a
    // wrong assertion but a plausible list: `nav a` returned sixteen
    // dashboard routes and eighteen docs pages, and the page it left out was
    // the one carrying an unlabelled input.
    expect(PAGE_ROUTES).toContain("/");
    expect(PAGE_ROUTES).toContain("/setup");
    expect(PAGE_ROUTES).toContain("/dashboard/settings");
    // The env reference moved out of README.md into a page (#1275), so it
    // is audited like every other screen a reader opens.
    expect(PAGE_ROUTES).toContain("/docs/configuration");
    // The app has more pages than any one menu lists.
    expect(PAGE_ROUTES.length).toBeGreaterThan(30);
    // An exemption for a page that no longer exists is a route quietly
    // dropped from the audit.
    for (const route of Object.keys(AUDITED_ELSEWHERE)) {
      expect(PAGE_ROUTES, `${route} is exempted but is not a route`).toContain(
        route,
      );
    }
  });

  // One test per route, not one test walking all of them (#510). The walk
  // was a single test under test.slow(), and under COVERAGE=1 its cost grew
  // with the square of the route count. Measured on one offline dev server
  // with nothing else running: goto took 155ms on the first route and
  // 1451ms on the 45th, and the walk took 62s against 25s without coverage.
  // Under the full gate's load the same walk crossed its 90s budget inside
  // AxeBuilder.analyze, which read as an axe hang and was not one.
  //
  // Why it grew is inferred, not measured: only goto time was timed, never
  // the flush payload. The coverage fixture flushes
  // Profiler.takePreciseCoverage before every page.goto, and precise
  // coverage roots every feedback vector the renderer has created
  // (https://v8.dev/blog/javascript-code-coverage, "Precise coverage"), so
  // by the V8 doc each flush should keep returning entries for every earlier
  // route's scripts and axe-core copy. That agrees with
  // e2e/support/coverage-fixture.ts: the entries persist across a document
  // swap, the dead document's counts do not.
  //
  // A test gets its own browser context, so its own renderer and coverage
  // session: each audit now pays for one navigation, inside the default
  // budget, with no test.slow(), retry or longer timeout. The old objection
  // to splitting, that it "would multiply the fixture cost by forty", does
  // not survive measurement: at 7eea9cb0, on the same kind of dev server
  // under COVERAGE=1 (repeatEach: 20, --workers=1), each route test averaged
  // 0.88s with a 1.7s maximum, about 40s for the 45 routes against 62s for
  // the walk.
  // The describe keeps the old title, so `--grep "every page route"` and the
  // repro command in #510 still select the per-route audits.
  test.describe("every page route has no serious violations", () => {
    for (const route of PAGE_ROUTES) {
      if (AUDITED_ELSEWHERE[route]) continue;
      test(route, async ({ page }) => {
        await page.goto(route);
        // Audit the settled page: a route audited before its <h1> is there
        // is an audit of a loader (Accounts and Sandboxes keep their own,
        // #99). Every page carries one <main> and one <h1> — the
        // setup wizard used to have neither, which axe reported as moderate
        // (landmark-one-main, page-has-heading-one, region), so the
        // structure is asserted here and not merely printed (#134).
        await expect(page.locator("main")).toBeVisible();
        await expect(
          page.getByRole("heading", { level: 1 }).first(),
        ).toBeVisible();
        // The landing page's architecture diagram mounts client-side, so an
        // audit that ran on arrival would be an audit of the loading
        // placeholder — and the diagram's `role="img"` label and its
        // `aria-describedby` caption reference (#178) are exactly the things
        // axe should be looking at.
        if (route === "/") {
          await expect(page.locator(".react-flow")).toBeVisible();
        }
        await expectNoSeriousA11yViolations(page, route);
      });
    }
  });

  // The not-found page is no route of its own, so the loop above never
  // opens it, and nothing above it renders a landmark or a heading: it had
  // neither until #845. Both ways in: a URL with no route at all, and a
  // dashboard page's notFound(), which Next answers with the same root
  // not-found page in place of the dashboard layout.
  for (const route of [
    "/definitely-not-a-page",
    "/dashboard/journeys/jr_none",
  ]) {
    test(`the not-found page at ${route}`, async ({ page }) => {
      await page.goto(route);
      await expectPageOutline(
        page,
        `the not-found page at ${route}`,
        "This page doesn't exist",
      );
      await expectNoSeriousA11yViolations(
        page,
        `the not-found page at ${route}`,
      );
    });
  }

  // The Accounts loading state renders only while a navigation to Accounts
  // is in flight, so no route audit ever saw it, and its line sat at 4.12:1
  // in zinc-500 (#864). The navigation is held at the server until the
  // audit is done. The click waits on the prefetch that carries this
  // route's loading shell, not on `/_tree`: that wait was tried here first
  // and was not enough, and a traced run committed an empty main. The trace
  // showed this route's prefetches in order, `/_tree` first and then a
  // second one with no segment header and a `next-router-state-tree`, and
  // the click 2ms after that second one started. So this waits on the
  // second prefetch alone (`loadingShellLanded`): in that trace it started
  // 28ms after `/_tree` answered, so waiting on it covers both.
  test("the Accounts loading state meets text contrast", async ({ page }) => {
    const navigation = await holdNavigation(page, "/dashboard/accounts");
    try {
      await page.goto("/dashboard");
      await expect(
        page.getByRole("main").getByRole("heading", { level: 1 }),
      ).toBeVisible();
      await expect
        .poll(navigation.loadingShellLanded, {
          message: "the Accounts loading shell was prefetched",
          timeout: 15_000,
        })
        .toBe(true);
      await page
        .locator("aside")
        .getByRole("link", { name: "Accounts", exact: true })
        .click();
      await expect(page.getByText("Loading Accounts")).toBeVisible();

      const results = await expectNoViolationsOfRule(
        page,
        "the Accounts loading state",
        "color-contrast",
        "main",
      );
      // The line was judged, not skipped.
      expect(
        results.passes
          .flatMap((rule) => rule.nodes)
          .some((node) => node.html.includes("Loading Accounts")),
      ).toBe(true);
    } finally {
      navigation.release();
    }
  });

  // Two journey labels render only where no audit looked (#864). Each step
  // number in the guide is one character, and axe files a one-character
  // text that falls short as `incomplete` (shortTextContent), never as a
  // violation, so every one passed every audit at 4.12:1, and 3.67:1 on the
  // selected zinc-900 cell. They are measured as painted instead. "linked by
  // explicit id only" shows only once the trace footer is 58rem wide, which
  // is the 1600 layout, and the footer sits below the trace's fold, where
  // axe skipped it until it was scrolled to (measured: no verdict at all).
  test("a journey at 1600, step numbers and state-now caption included, meets text contrast", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto("/dashboard/journeys/examples/successful-checkout");
    const guide = page.getByRole("list", { name: "Checkout guide" });
    const steps = guide.getByRole("listitem");
    await expect(steps).toHaveCount(6);
    await expect(guide.locator('[aria-current="step"]')).toHaveCount(1);
    for (const [index, step] of (await steps.all()).entries()) {
      const measured = await paintedContrast(
        step.getByText(String(index + 1), { exact: true }),
      );
      expect(
        measured,
        `step ${index + 1}'s number is ${measured}:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }

    const caption = page.getByText("linked by explicit id only");
    await caption.scrollIntoViewIfNeeded();
    await expect(caption).toBeVisible();
    const results = await expectNoViolationsOfRule(
      page,
      "a journey at 1600 with its state-now caption",
      "color-contrast",
    );
    expect(
      results.passes
        .flatMap((rule) => rule.nodes)
        .some((node) => node.html.includes("linked by explicit id only")),
    ).toBe(true);
  });

  // Not a severity gap, which is what this comment used to claim: axe-core
  // hard-codes `color-contrast` at `impact: 'serious'`, so the cancellation
  // audit below catches a regression here too. Measured, by putting both
  // label sets back to zinc-500: BOTH tests fail, the cancellation one on
  // `serious: color-contrast` at 3.67:1.
  //
  // What this test adds is where and when. `staticPageRoutes()` filters out
  // any path containing "[", so `appPageRoutes()` never yields these two
  // dynamic routes and the route loop above never opens them; the only other
  // audit they get is the cancellation one, mid-interaction with a
  // confirmation open. This is their resting-state audit, and it fails under
  // a name that says contrast and says which surface.
  test("invoice and payout detail labels meet text contrast", async ({
    page,
  }) => {
    const details = [
      {
        label: "invoice detail summary",
        url: `/dashboard/invoices/${SAMPLE_INVOICES.sent}`,
      },
      {
        label: "payout detail summary",
        url: `/dashboard/payouts/${SAMPLE_PAYOUT_BATCHES.success}`,
      },
    ];

    for (const detail of details) {
      await page.goto(detail.url);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await expectNoViolationsOfRule(page, detail.label, "color-contrast");
    }
  });

  // Both contrast pins below, the drawer's and the subscription status
  // reason's, audit labels rendered only when the data carries the field, so
  // a route audit over a fixture without it passes while checking nothing
  // (#574). Each first proves the conditional field is on screen, then runs
  // the contrast rule alone so the failure names it. The describe also holds
  // the page-wide audit of the open drawer, which runs every rule and proves
  // no conditional field. It lives under reduced motion for the reason
  // inside: since #669 contrast actually runs on that audit, and in motion
  // it fails on the fading rows axe catches mid-fade, not on the drawer.
  test.describe("webhook drawer under reduced motion", () => {
    // Audit the drawer at rest. In motion axe measures in-flight color: it
    // read the fading attempt rows at 1.8:1. Reduced motion stops the slide
    // (app/globals.css) and every fade and pulse that honors
    // motion-reduce, so each run audits the same settled grid.
    test.use({ contextOptions: { reducedMotion: "reduce" } });

    test("the webhook drawer, resource tiles and retries caption included, meets text contrast", async ({
      page,
    }) => {
      // Capture events tie back to their order and sale events to their
      // subscription, so these two seeded deliveries render all three tiles.
      const deliveries = [
        { id: SAMPLE_EVENTS.captureCompleted, tile: "Copy order ID" },
        { id: SAMPLE_EVENTS.saleCompleted, tile: "Copy subscription ID" },
      ];

      for (const delivery of deliveries) {
        await page.goto(`/dashboard/webhooks?event=${delivery.id}`);
        const drawer = page.getByRole("dialog", { name: /Webhook event/ });
        await expect(drawer).toContainText(delivery.id);
        await expect(
          drawer.getByRole("button", { name: "Copy resource ID" }),
        ).toBeVisible();
        await expect(
          drawer.getByRole("button", { name: delivery.tile }),
        ).toBeVisible();
        await expect(drawer.getByText("retries recorded")).toBeVisible();
        // Workaround for an axe-core defect (#669): at this project's 1280 by
        // 720 the payload <pre> runs past the fold inside the scrolling
        // drawer body, and color-contrast throws instead of checking it.
        // Upstream and the measurement are on fitToViewport.
        await fitToViewport(page, drawer);
        const { passes } = await expectNoViolationsOfRule(
          page,
          `webhook drawer for ${delivery.id}`,
          "color-contrast",
          '[role="dialog"]',
        );
        // No error and no violation is also what a rule with nothing to
        // check returns, so the drawer's text has to be in the passes.
        expect(
          passes.flatMap((result) => result.nodes).length,
          `color-contrast checked text in the drawer for ${delivery.id}`,
        ).toBeGreaterThan(0);
      }
    });

    test("the webhook payload drawer has no serious violations while it is open", async ({
      page,
    }) => {
      // The ?event= deep link, not a row click: it opens the same drawer on a
      // named seeded delivery, so the audit is of one known payload. The
      // failing one, with its handler's answer open, so the Response
      // disclosure and the blocks inside it are audited too (#1220).
      await page.goto(
        `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureDenied}`,
      );

      const drawer = page.getByRole("dialog", { name: /Webhook event/ });
      await expect(drawer).toBeVisible();
      await expect(drawer).toContainText(SAMPLE_EVENTS.captureDenied);
      const response = drawer.getByRole("button", { name: /^Response \(/ });
      await response.click();
      await expect(response).toHaveAttribute("aria-expanded", "true");
      await expect(
        drawer.getByRole("group", { name: "Response body" }),
      ).toBeVisible();
      // The "Your handler" block (#1268) is in the audit too: plain text
      // and a docs link here, because this server forwards nowhere and so
      // nothing can stamp a delivery. The stamped block is audited on the
      // forwarding server, in e2e/webhook-verify.spec.ts.
      await expect(drawer.getByTestId("handler-verification")).toContainText(
        "No verification by your handler seen yet.",
      );
      await expect(
        drawer.getByRole("link", { name: "Read how to verify a delivery" }),
      ).toBeVisible();
      // The same axe-core workaround as the test above (#669).
      await fitToViewport(page, drawer);
      await expectNoSeriousA11yViolations(
        page,
        "/dashboard/webhooks with the payload drawer and a handler's answer open",
      );
    });

    test("the payload drawer's Copy as test is a keyboard stop that announces the copy, with no serious violations (#1201)", async ({
      page,
      context,
    }) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.goto(
        `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`,
      );
      const drawer = page.getByRole("dialog", { name: /Webhook event/ });
      // A deep link renders the drawer on the server; a key pressed before
      // hydration reaches no handler.
      await expect(drawer).toHaveAttribute("data-hydrated", "true");

      // Keyboard only: the next Tab stop after Copy JSON, and Enter copies.
      await drawer.getByRole("button", { name: "Copy JSON" }).focus();
      await page.keyboard.press("Tab");
      const copyAsTest = drawer.getByRole("button", {
        name: "Copy as test: a Vitest test that sends this payload, signed, to your handler",
      });
      await expect(copyAsTest).toBeFocused();
      await expect(copyAsTest).toHaveText("Copy as test");
      await page.keyboard.press("Enter");
      // Its name flips to the outcome in the polite live region, as every
      // copy button's does, and focus stays on it.
      const copied = drawer.getByRole("button", { name: "Copied" });
      await expect(copied).toBeFocused();
      await expect(copied).toHaveAttribute("aria-live", "polite");
      const clip = await page.evaluate(() => navigator.clipboard.readText());
      expect(clip).toContain("await paypalEmulator.signWebhook(body);");
      expect(clip).toContain(`"id": "${SAMPLE_EVENTS.captureCompleted}"`);

      // The same axe-core workaround as the tests above (#669).
      await fitToViewport(page, drawer);
      await expectNoSeriousA11yViolations(
        page,
        "/dashboard/webhooks with the payload drawer's Copy as test pressed",
      );
    });
  });

  test("an API Requests row with its response headers open has no serious violations (#1220)", async ({
    page,
  }) => {
    // The seeded rate-limited create: its row carries a Retry-After. Reduced
    // motion, so the trace panel is audited at rest rather than mid-fade
    // (its enter transition is motion-safe gated, requests-client.tsx).
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/dashboard/requests");
    const row = page
      .locator("tbody tr")
      .filter({ has: page.getByText("429", { exact: true }) })
      .first();
    await row.getByRole("button", { name: /Expand request POST/ }).click();
    await expect(
      page.getByText("Response headers", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(/retry-after: 1/)).toBeVisible();
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/requests with a row's response headers open",
    );
  });

  test("a subscription status reason meets text contrast", async ({
    page,
    request,
  }) => {
    // No seeded subscriber carries a reason: PayPal records one only on
    // suspend or cancel, so this spec makes one through the emulator. It
    // goes to the customer first seen longest ago, so the Customers list
    // keeps its order for the customer-detail audit below, which follows the
    // first row.
    const reason = "Paused for a billing review";
    const id = await approvedSubscription(request, {
      email: SAMPLE_EMAILS.chen,
    });
    const suspended = await request.post(
      `${MOCK}/v1/billing/subscriptions/${id}/suspend`,
      { headers: await authed(request), data: { reason } },
    );
    expect(suspended.status()).toBe(204);

    await page.goto("/dashboard/subscriptions");
    await expect(
      page.locator(`tr[id="${id}"]`).getByText(reason, { exact: true }),
    ).toBeVisible();
    await expectNoViolationsOfRule(
      page,
      "subscriptions with a status reason",
      "color-contrast",
    );
  });

  test("status explanations on webhooks and payouts have no serious violations", async ({
    page,
  }) => {
    await page.goto("/dashboard/webhooks");
    const webhookStatus = page
      .getByRole("button", { name: "DELIVERED", exact: true })
      .first();
    await webhookStatus.focus();
    await expect(webhookStatus).toHaveAttribute("aria-expanded", "true");
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/webhooks with a status explanation open",
    );
    await page.keyboard.press("Escape");
    await expect(webhookStatus).toHaveAttribute("aria-expanded", "false");

    await page.goto("/dashboard/payouts");
    const payoutStatus = page
      .locator("tbody tr")
      .filter({ hasText: SAMPLE_PAYOUT_BATCHES.pending })
      .getByRole("button", { name: "PENDING", exact: true });
    await payoutStatus.focus();
    await expect(payoutStatus).toHaveAttribute("aria-expanded", "true");
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/payouts with a status explanation open",
    );
    await page.keyboard.press("Escape");
    await expect(payoutStatus).toHaveAttribute("aria-expanded", "false");
  });

  test("subscriber cancel, plan-change and Simulate menus, the Advance to date… picker and the Simulated to chip have no serious violations", async ({
    page,
    request,
  }) => {
    // A subscriber of this spec's own to advance, so the seeded rows the
    // other audits read keep their real-time billing.
    const advanced = await approvedSubscription(request, {
      email: "a11y-advance@test.example.com",
    });
    await page.goto("/dashboard/subscriptions");
    const row = page.locator(`tr[id="${SAMPLE_SUBSCRIBERS.chen}"]`);

    await row
      .getByRole("button", { name: "Cancel subscription", exact: true })
      .click();
    await expect(row.getByRole("button", { name: "Keep" })).toBeFocused();
    await expectNoSeriousA11yViolations(
      page,
      "the subscriber cancel confirmation",
    );

    await page.keyboard.press("Escape");
    await row.getByRole("button", { name: "Change plan" }).click();
    await expect(
      row.getByRole("combobox", { name: "Choose a new plan." }),
    ).toBeFocused();
    await expectNoSeriousA11yViolations(
      page,
      "the subscriber plan-change confirmation",
    );

    // The Simulate menu floats over the page (#966): its note, groups and
    // described items are audited open, where they exist.
    await page.keyboard.press("Escape");
    await openSimulateMenu(row);
    await expectNoSeriousA11yViolations(page, "the subscriber Simulate menu");

    // Expire term asks first in the row, like Cancel (#975).
    await page.keyboard.press("Escape");
    await (
      await openSimulateMenu(row)
    )
      .getByRole("menuitem", { name: "Expire term" })
      .click();
    await expect(row.getByRole("button", { name: "Keep" })).toBeFocused();
    await expectNoSeriousA11yViolations(
      page,
      "the subscriber expire confirmation",
    );
    await page.keyboard.press("Escape");
    await expect(row.getByRole("button", { name: /^Simulate/ })).toBeFocused();

    // The date picker shares the row's Actions cell (#1182), and its input
    // carries a visible label.
    await page.keyboard.press("Escape");
    const advancedRow = page.locator(`tr[id="${advanced}"]`);
    const picker = advancedRow.getByLabel("Advance billing to");
    await (
      await openSimulateMenu(advancedRow)
    )
      .getByRole("menuitem", { name: "Advance to date…" })
      .click();
    await expect(picker).toBeFocused();
    await expect(
      advancedRow.getByText("Advance billing to", { exact: true }),
    ).toBeVisible();
    await expectNoSeriousA11yViolations(page, "the Advance to date… picker");

    // The picker starts on the next billing date, so Advance bills that one
    // cycle, dated after today: the row shows the chip.
    await advancedRow.getByRole("button", { name: "Advance" }).click();
    const chip = advancedRow.getByRole("button", { name: /^Simulated to / });
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAccessibleName(
      /\. Billing for this subscription has been simulated up to \d{4}-\d{2}-\d{2}\. Real date: \d{4}-\d{2}-\d{2}\.$/,
    );
    const measured = await paintedContrast(chip);
    expect(
      measured,
      `the Simulated to chip is ${measured}:1`,
    ).toBeGreaterThanOrEqual(4.5);
    await expectNoSeriousA11yViolations(
      page,
      "a row with the Simulated to chip",
    );
  });

  test("dispute forms have no serious violations", async ({ page }) => {
    await page.goto("/dashboard/disputes");
    const row = page.locator(`tr[id="${SAMPLE_DISPUTES.needsResponse}"]`);

    await row.getByRole("button", { name: "Offer", exact: true }).click();
    await expect(row.getByLabel("Offer amount")).toBeFocused();
    await expectNoSeriousA11yViolations(page, "the dispute offer form");

    await row.getByRole("button", { name: "Cancel" }).click();
    await expect(
      row.getByRole("button", { name: "Offer", exact: true }),
    ).toBeFocused();
    await row.getByRole("button", { name: "Accept claim" }).click();
    await expect(row.getByRole("button", { name: "Keep" })).toBeFocused();
    await expectNoSeriousA11yViolations(
      page,
      "the dispute accept confirmation",
    );

    // The two adjudications ask the same way (#1193). Escape backs out to
    // the button that asked, so nothing on the sample dispute changes.
    for (const [asked, trigger, state] of [
      ["Accept claim", "Win as seller", "the dispute seller-win confirmation"],
      ["Win as seller", "Buyer wins", "the dispute buyer-win confirmation"],
    ] as const) {
      await page.keyboard.press("Escape");
      await expect(row.getByRole("button", { name: asked })).toBeFocused();
      await row.getByRole("button", { name: trigger }).click();
      await expect(row.getByRole("button", { name: "Keep" })).toBeFocused();
      await expectNoSeriousA11yViolations(page, state);
    }
    await page.keyboard.press("Escape");
    await expect(row.getByRole("button", { name: "Buyer wins" })).toBeFocused();
  });

  test("the saved method Forget confirmation has no serious violations", async ({
    page,
    request,
  }) => {
    // A wallet vaulted at capture, so a saved method of this spec's own is
    // on the buyer's page (the sample dataset seeds none).
    const email = "a11y-forget@personal.example.com";
    const created = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: { ...(await authed(request)), Prefer: "return=representation" },
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "31.00" } }],
        payment_source: {
          paypal: {
            email_address: email,
            attributes: {
              vault: { store_in_vault: "ON_SUCCESS", usage_type: "MERCHANT" },
            },
          },
        },
      },
    });
    const { id: orderId } = (await created.json()) as { id: string };
    expect((await request.get(`${MOCK}/approve?token=${orderId}`)).ok()).toBe(
      true,
    );
    const captured = await request.post(
      `${MOCK}/v2/checkout/orders/${orderId}/capture`,
      { headers: await authed(request) },
    );
    expect(captured.status()).toBe(201);

    await page.goto(`/dashboard/customers/${encodeURIComponent(email)}`);
    const forget = page.getByRole("button", { name: "Forget" }).first();
    await forget.click();
    await expect(page.getByRole("button", { name: "Keep" })).toBeFocused();
    await expectNoSeriousA11yViolations(
      page,
      "the saved method Forget confirmation",
    );
    await page.keyboard.press("Escape");
    await expect(forget).toBeFocused();
  });

  test("invoice and payout cancellation confirmations have no serious violations", async ({
    page,
  }) => {
    await page.goto(`/dashboard/invoices/${SAMPLE_INVOICES.sent}`);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("button", { name: "Keep" })).toBeFocused();
    await expectNoSeriousA11yViolations(
      page,
      "the invoice cancellation confirmation",
    );
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Cancel" })).toBeFocused();

    await page.goto(`/dashboard/payouts/${SAMPLE_PAYOUT_BATCHES.success}`);
    await page.getByRole("button", { name: "Cancel payout" }).click();
    await expect(page.getByRole("button", { name: "Keep" })).toBeFocused();
    await expectNoSeriousA11yViolations(
      page,
      "the payout cancellation confirmation",
    );
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("button", { name: "Cancel payout" }),
    ).toBeFocused();
  });

  test("every Settings tab has no serious violations", async ({ page }) => {
    // The loop above audits `/dashboard/settings`, which renders the default
    // tab and nothing else — three quarters of this page's controls, the
    // chaos form and the cassette radio group included, are only in the
    // document with their own `?tab=` on the URL.
    for (const { id, label } of SETTINGS_TABS) {
      await page.goto(settingsUrl(id));
      await expect(page.locator("main")).toBeVisible();
      // The tab this URL asked for really is the one showing: four audits of
      // a page that fell back to the default would report "no violations"
      // four times over the same panel.
      await expect(
        page.getByRole("tab", { name: label, selected: true }),
      ).toBeVisible();
      await expectNoSeriousA11yViolations(page, settingsUrl(id));
    }
  });

  test("Connect step 2 has no serious violations on any handler framework tab", async ({
    page,
  }) => {
    // The route loop audits /dashboard/connect on step 1, the only step it
    // renders. Step 2 holds the forward target field, the handler tabs
    // (#1240), the verification values (#1244) and the fire control
    // (#1248), so each framework tab is audited here, text contrast
    // included.
    await page.goto("/dashboard/connect");
    const step = page
      .getByRole("tablist", { name: "Connect steps" })
      .getByRole("tab", { name: "2. Receive webhooks" });
    await step.click();
    await expect(step).toHaveAttribute("aria-selected", "true");
    const frameworks = page.getByRole("tablist", { name: "Handler framework" });
    for (const name of ["Next.js", "Laravel (PHP)", "Django (Python)"]) {
      const tab = frameworks.getByRole("tab", { name });
      await tab.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      await expect(
        page.getByText("No PayPal SDK ships a verify method"),
      ).toBeVisible();
      await expectNoSeriousA11yViolations(
        page,
        `/dashboard/connect step 2, ${name}`,
      );
    }
  });

  test("every Test Lab task has no serious violations", async ({ page }) => {
    for (const { id, label } of TEST_LAB_TABS) {
      const url = `/dashboard/sandbox?tab=${id}`;
      await page.goto(url);
      await expect(
        page.getByRole("tab", { name: label, selected: true }),
      ).toBeVisible();
      await expectNoSeriousA11yViolations(page, url);
    }
  });

  test("the Test Lab's first order, by keyboard: chip, create, approve in the overlay, capture (#1022)", async ({
    page,
  }) => {
    const url = "/dashboard/sandbox";
    await page.goto(url);
    const dialog = page.getByRole("dialog", {
      name: "Simulated buyer approval",
    });

    // Chip select: a key pressed before hydration is swallowed, so retry
    // until React has the handler, as the Known order test does.
    const chip = page.getByRole("button", { name: /^10\.49 / });
    await expect(async () => {
      await chip.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByLabel("Amount")).toHaveValue("10.49", {
        timeout: 1_000,
      });
    }).toPass({ timeout: 10_000 });

    // Create: Tab from the last chip to the Intent select, then the submit.
    await page.getByRole("button", { name: /^10\.99 / }).focus();
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("Intent")).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(page.getByText("201 Created").first()).toBeVisible();

    // The console showing that create response: axe over it, and by
    // keyboard its order chip leads straight to the request body toggle,
    // with no new-tab approve link between them on the emulator (#1091).
    await expectNoSeriousA11yViolations(
      page,
      `${url} with the create response in the console`,
    );
    const response = page.getByRole("region", { name: "Response" });
    await response.getByRole("link", { name: /ORD-/ }).focus();
    await page.keyboard.press("Tab");
    await expect(
      response.getByRole("button", { name: /Request body/ }),
    ).toBeFocused();

    // Approve: the hint's control opens the overlay, focus moves into it,
    // and axe sees the dialog over the page.
    const approve = page.getByRole("button", { name: "Approve as the buyer" });
    await approve.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
    await expectNoSeriousA11yViolations(
      page,
      `${url} with the approval overlay open`,
    );
    await page.keyboard.press("Tab");
    await expect(
      dialog.getByRole("button", { name: "Approve payment" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    // The result is announced: its heading, one level under the overlay's
    // h2 title, takes focus inside a status region (#865).
    const resultHeading = dialog
      .getByRole("status")
      .getByRole("heading", { name: "Order approved", level: 3 });
    await expect(resultHeading).toBeFocused();
    // Tab from that heading stays in the dialog. Nothing focusable follows
    // it, and the heading is outside the Tab cycle, so the trap used to let
    // Tab through to the page behind (lib/focus-trap.ts, trapTabTarget).
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();

    // Escape closes it and hands focus back to the control that opened it.
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(approve).toBeFocused();
    await expectNoSeriousA11yViolations(
      page,
      `${url} after the overlay closed`,
    );

    // Capture: forward through Step 2 to its submit.
    await page.getByLabel("Order ID").focus();
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("button", { name: /orders\/\{id\}\/capture/ }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("pre").filter({ hasText: "CAP-" })).toBeVisible();
  });

  test("the Test Lab simulator with a preselected event has no serious violations", async ({
    page,
  }) => {
    // Unlike the default capture event, this renders the subscription picker.
    const eventType = "BILLING.SUBSCRIPTION.ACTIVATED";
    const webhooksTab = TEST_LAB_TABS.find((tab) => tab.id === "webhooks");
    if (!webhooksTab) throw new Error("The Test Lab Webhooks tab is missing");
    const url = `/dashboard/sandbox?simulate=${encodeURIComponent(eventType)}`;
    await page.goto(url);

    await expect(
      page.getByRole("tab", { name: webhooksTab.label, selected: true }),
    ).toBeVisible();
    await expect(page.getByLabel("Event type")).toHaveValue(eventType);
    await expect(
      page
        .getByRole("tabpanel", { name: webhooksTab.label })
        .getByLabel(/^Subscription/),
    ).toBeVisible();
    await expect(
      page.getByRole("complementary", { name: "Dashboard navigation" }),
    ).toBeVisible();
    await expect(
      page.getByRole("complementary", { name: "Test Lab response" }),
    ).toBeVisible();
    await expectNoViolationsOfRule(page, url, "landmark-unique");
    await expectNoSeriousA11yViolations(page, url);
  });

  test("filtered payments have no serious violations", async ({ page }) => {
    const url = `/dashboard/payments?from=2020-01-01&to=2099-12-31&q=${encodeURIComponent(SAMPLE_ORDERS.chenCaptured)}&status=COMPLETED&type=order&currency=USD`;
    await page.goto(url);

    await expect(page.getByLabel("Search", { exact: true })).toHaveValue(
      SAMPLE_ORDERS.chenCaptured,
    );
    await expect(page.getByLabel("From", { exact: true })).toHaveValue(
      "2020-01-01",
    );
    await expect(page.getByLabel("To", { exact: true })).toHaveValue(
      "2099-12-31",
    );
    await expect(
      page.getByRole("link", {
        name: SAMPLE_ORDERS.chenCaptured,
        exact: true,
      }),
    ).toBeVisible();

    // The chips are links, one current per group, told apart by
    // aria-current as well as style, at least 24px square, and reached by
    // Tab in the order Status, Type, Currency (#1193).
    const groups = ["Status", "Type", "Currency"].map((name) =>
      page.getByRole("list", { name, exact: true }).getByRole("link"),
    );
    for (const [index, current] of ["COMPLETED", "Order", "USD"].entries()) {
      const chips = groups[index];
      if (!chips) throw new Error("A chip group is missing");
      await expect(chips.and(page.locator('[aria-current="page"]'))).toHaveText(
        [current],
      );
      for (const chip of await chips.all()) {
        const box = await chip.boundingBox();
        expect(box?.height ?? 0).toBeGreaterThanOrEqual(24);
        expect(box?.width ?? 0).toBeGreaterThanOrEqual(24);
      }
    }
    const [status, type, currency] = groups;
    if (!status || !type || !currency) {
      throw new Error("A chip group is missing");
    }
    await status.last().focus();
    await page.keyboard.press("Tab");
    await expect(type.first()).toBeFocused();
    await type.last().focus();
    await page.keyboard.press("Tab");
    await expect(currency.first()).toBeFocused();

    // The timeline expander column was an empty <th> (#514): a minor
    // finding, which the severity-gated audit below only logs.
    await expectNoViolationsOfRule(page, url, "empty-table-header");
    await expectNoSeriousA11yViolations(page, url);
  });

  test("the catalog page's unsaved-edits diff has no serious violations, and says which lines Save would remove", async ({
    page,
  }) => {
    // The route loop above audits /dashboard/catalog in its CLEAN state: the
    // code panel is a plain listing until a field changes, and renders the
    // diff only then (components/dashboard/catalog/diff-panel.tsx). So the
    // rows #413 is about had never been on screen while axe was looking, and
    // the dirty state was reached by one spec that asserts the saved FILE
    // (e2e/catalog-editor-fields.spec.ts).
    await page.goto("/dashboard/catalog");
    await expect(page.locator("main")).toBeVisible();

    // Dirtied by label, the way that spec dirties it, and deliberately NOT
    // saved: this server's throwaway catalog file has to stay exactly as the
    // other surface suites found it.
    await page.getByLabel("acme-pro product name").fill("Acme Pro Edited");
    await expect(page.getByText("· unsaved changes")).toBeVisible();

    // The accessibility TREE, not a class name. Chromium exposes the block
    // as one text run, and before #413 that run read
    // `name: "Acme Pro", name: "Acme Pro Edited",` — the same field
    // twice, with the tint and the aria-hidden gutter marker carrying the
    // difference and nothing saying it. A test that asserted `sr-only` was
    // on a span would pass with the span empty.
    //
    // Every space after a colon is written `\s` on purpose: an aria snapshot
    // is parsed as YAML, and a literal ": " inside the pattern is a nested
    // mapping ("Nested mappings are not allowed in compact mappings").
    await expect(page.getByRole("main")).toMatchAriaSnapshot(`
      - text: /Removed:\\s+name:\\s+"Acme Pro",\\s+Added:\\s+name:\\s+"Acme Pro Edited",/
    `);

    // Workaround for an axe-core defect (#669): the diff's code block, a
    // scroll region inside the scrolling <main>, sits past the fold at this
    // project's 1280 by 720, and color-contrast threw on its first comment
    // instead of checking the page. Upstream and the measurement are on
    // fitToViewport.
    await fitToViewport(page, page.getByRole("main"));
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/catalog with unsaved edits",
    );
  });

  test("the refund amount uses a real label and remains keyboard operable", async ({
    page,
  }) => {
    await page.goto("/dashboard/payments");
    const refund = page
      .getByRole("button", { name: "Refund", exact: true })
      .first();
    await refund.focus();
    await page.keyboard.press("Enter");

    const amount = page.getByRole("spinbutton", { name: "Refund amount" });
    await expect(amount).toBeFocused();
    const id = await amount.getAttribute("id");
    expect(id).toBeTruthy();
    await expect(amount).not.toHaveAttribute("aria-label");
    const label = page.locator(`label[for="${id}"]`);
    await expect(label).toHaveText("Refund amount");

    await page.getByRole("button", { name: "Keep" }).focus();
    // The clipped sr-only label needs activation without pointer hit testing.
    await label.evaluate((element: HTMLLabelElement) => element.click());
    await expect(amount).toBeFocused();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("12.34");
    await expect(amount).toHaveValue("12.34");
    // Workaround for an axe-core defect (#669, #730): the filter chips
    // (#1193) push the table down, so the table's horizontal scroller, a
    // scroll region inside the scrolling <main>, has its midpoint past the
    // fold at 1280 by 720, and color-contrast throws on the first header
    // instead of checking the page. Upstream and the measurement are on
    // fitToViewport.
    await fitToViewport(page, page.locator("main"));
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/payments with the refund question open",
    );
  });

  test("an expanded Activity group has no serious violations", async ({
    page,
  }) => {
    // The route loop audits /dashboard/activity collapsed; the timeline a
    // group opens into is only on screen after a click (#984). The first
    // group is opened from the keyboard, the way the audit's user would.
    await page.goto("/dashboard/activity");
    const expander = page
      .getByRole("button", { name: /^Expand activity for / })
      .first();
    await expect(async () => {
      await expander.focus();
      await page.keyboard.press("Enter");
      await expect(
        page.getByRole("list", { name: /^Activity for .+, oldest first$/ }),
      ).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/activity with a group expanded",
    );
  });

  test("the payment and customer detail routes have no serious violations", async ({
    page,
  }) => {
    // Both are reached the way a user reaches them — by following a row —
    // which is a SOFT navigation: the new document title arrives with the
    // route's metadata, a moment after the heading paints. The audit helper
    // waits for that title itself (e2e/support/axe.ts, #508).
    await page.goto("/dashboard/payments");
    await page.locator('a[href^="/dashboard/payments/"]').first().click();
    await waitForSoftNavigation(page, /\/dashboard\/payments\/.+/);
    await expect(page.locator("h1").first()).toBeVisible();
    await expectNoSeriousA11yViolations(page, page.url());

    await page.goto("/dashboard/customers");
    await page.locator('a[href^="/dashboard/customers/"]').first().click();
    await waitForSoftNavigation(page, /\/dashboard\/customers\/.+/);
    await expect(page.locator("h1").first()).toBeVisible();
    await expectNoSeriousA11yViolations(page, page.url());
  });

  // A workflow page is a dynamic route, so the static walk never sees it,
  // and the Run in CI card has two states (#1254): the CI step for a
  // headless workflow, and the refusal for one with a buyer approval step.
  test("a workflow's Run in CI card has no serious violations, with its step and with its refusal", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/dashboard/workflows");
    await page.getByLabel("Workflow definition (JSON)").fill(
      JSON.stringify({
        format: WORKFLOW_FORMAT,
        version: WORKFLOW_VERSION,
        name: "Run in CI card audit (e2e)",
        steps: [
          {
            kind: "request",
            name: "Create order",
            method: "POST",
            path: "/v2/checkout/orders",
            body: {
              intent: "CAPTURE",
              purchase_units: [
                { amount: { currency_code: "USD", value: "8.00" } },
              ],
            },
          },
        ],
      }),
    );
    await page.getByRole("button", { name: "Import workflow" }).click();
    await waitForSoftNavigation(page, /\/dashboard\/workflows\/wf-/);
    const ci = page.getByRole("region", { name: "Run in CI" });
    // Operable from the keyboard, and the outcome is announced in its name.
    const copy = ci.getByRole("button", { name: "Copy CI step" });
    await copy.focus();
    await page.keyboard.press("Enter");
    await expect(ci.getByRole("button", { name: "Copied" })).toBeFocused();
    await expectNoSeriousA11yViolations(
      page,
      "the Run in CI card with its step",
    );

    await page.goto("/dashboard/workflows");
    await page
      .getByRole("button", { name: "Add the checkout example" })
      .click();
    await waitForSoftNavigation(page, /\/dashboard\/workflows\/wf-/);
    await expect(ci).toContainText("This workflow cannot run in CI.");
    await expectNoSeriousA11yViolations(
      page,
      "the Run in CI card with its refusal",
    );
  });

  // #1218: the subscription page, followed from its row like the two above,
  // on both tabs and on the not-found state an unknown id gets.
  test("the subscription detail route, both tabs and its not-found page have no serious violations", async ({
    page,
  }) => {
    await page.goto("/dashboard/subscriptions");
    await page
      .locator(`a[href="/dashboard/subscriptions/${SAMPLE_SUBSCRIBERS.chen}"]`)
      .click();
    await waitForSoftNavigation(
      page,
      `/dashboard/subscriptions/${SAMPLE_SUBSCRIBERS.chen}`,
    );
    await expect(page.getByText("Lifecycle timeline")).toBeVisible();
    await expectNoSeriousA11yViolations(page, page.url());

    await page
      .getByRole("tab", { name: "Resource JSON (as your app receives it)" })
      .click();
    await waitForSoftNavigation(page, /\?tab=json$/);
    await expect(
      page.getByRole("group", { name: "Subscription JSON" }),
    ).toBeVisible();
    // Below the fold of the scrolling <main>, axe's color-contrast throws
    // on the JSON block instead of checking it (#669, fitToViewport).
    await fitToViewport(page, page.locator("main"));
    await expectNoSeriousA11yViolations(page, page.url());

    await page.goto("/dashboard/subscriptions/I-NO-SUCH-ID");
    await expect(
      page.getByRole("heading", { name: /No subscription has the id/ }),
    ).toBeVisible();
    await expectNoSeriousA11yViolations(page, page.url());
  });

  // #1223: every tab of the payment, invoice, payout and customer pages, and
  // the inspector's not-found and refusal answers (`/dashboard/inspect` with
  // no id is a static route, audited by the route loop above).
  test("each object page tab and the object inspector have no serious violations", async ({
    page,
  }) => {
    const pages = [
      [`/dashboard/payments/${SAMPLE_ORDERS.chenCaptured}`, "Payment views"],
      [`/dashboard/invoices/${SAMPLE_INVOICES.paid}`, "Invoice views"],
      [`/dashboard/payouts/${SAMPLE_PAYOUT_BATCHES.success}`, "Payout views"],
      [
        `/dashboard/customers/${encodeURIComponent(SAMPLE_EMAILS.chen)}`,
        "Customer views",
      ],
    ] as const;
    for (const [href, label] of pages) {
      await page.goto(href);
      const tabs = page.getByRole("tablist", { name: label });
      const names = await tabs.getByRole("tab").allTextContents();
      expect(names[0]).toBe("Overview");
      for (const name of names) {
        const tab = tabs.getByRole("tab", { name, exact: true });
        await tab.click();
        await expect(tab).toHaveAttribute("aria-selected", "true");
        // Below the fold of the scrolling <main>, axe's color-contrast
        // throws on a JSON block instead of checking it (#669).
        await fitToViewport(page, page.locator("main"));
        await expectNoSeriousA11yViolations(page, `${page.url()} (${name})`);
      }
    }

    for (const [id, heading] of [
      ["NO-RECORD-1223", "No record has the id NO-RECORD-1223"],
      ["..%2Fx", /^No record has the id /],
    ] as const) {
      await page.goto(`/dashboard/inspect/${id}`);
      await expect(
        page.getByRole("heading", { level: 1, name: heading }),
      ).toBeVisible();
      await expectNoSeriousA11yViolations(page, `/dashboard/inspect/${id}`);
    }
  });

  test("every customer timeline kind pill meets text contrast", async ({
    page,
  }) => {
    // The audit above follows the first customer row, whose timeline has no
    // webhook entry, so the webhook pill that measured 4.23:1 was never on
    // screen while axe looked (#674). The seeded Sarah Chen has all three
    // kinds: her captured order, her subscription, and the capture,
    // activation and renewal deliveries that name them
    // (lib/sample-events.ts). Each kind is asserted first, so a seed that
    // loses one fails here rather than auditing fewer pills.
    await page.goto(
      `/dashboard/customers/${encodeURIComponent(SAMPLE_EMAILS.chen)}`,
    );
    const timeline = page.locator("section", {
      has: page.getByRole("heading", { name: "Timeline" }),
    });
    for (const kind of ["payment", "subscription", "webhook"]) {
      await expect(
        timeline.getByText(kind, { exact: true }).first(),
        `a ${kind} pill on the timeline`,
      ).toBeVisible();
    }
    await expectNoViolationsOfRule(
      page,
      "a customer timeline with every kind pill",
      "color-contrast",
    );
  });

  test("the buyer approval interstitial has no serious violations, one main and one h1", async ({
    page,
    request,
  }) => {
    // A buyer arrives from PayPal's approve link, which needs an order to
    // exist — the reason this route is exempt from the loop above.
    const order = await createOrder(request, { amount: "55.00" });
    await page.goto(`/approve?token=${order.id}`);

    await expect(
      page.getByRole("button", { name: /Approve/ }).first(),
    ).toBeVisible();
    await expectNoSeriousA11yViolations(page, "/approve");
    // /approve sits outside the dashboard layout's <main>, so its outline is
    // its own (#670). Every state the card can open in has a title, so each
    // is pinned: a state that lost its heading would pass the audit above.
    await expectPageOutline(
      page,
      "/approve for an order",
      "Pay merchant@business.example.com",
    );

    const subscription = await createSubscription(request, {
      email: "a11y-approve@test.example.com",
    });
    await page.goto(`/approve?token=${subscription.id}`);
    await expectPageOutline(
      page,
      "/approve for a subscription",
      "Subscribe with merchant@business.example.com",
    );

    await page.goto("/approve?token=ORD-A11Y-UNKNOWN");
    await expectPageOutline(
      page,
      "/approve for an unknown order",
      "Order not found",
    );

    await page.goto("/approve");
    await expectPageOutline(
      page,
      "/approve with no token",
      "Missing approval token",
    );
  });

  test("the buyer approval result states, by keyboard: announced, focused, no serious violations (#865)", async ({
    page,
    request,
  }) => {
    // One approvable token per kind the standalone page serves. A plan
    // change shares the subscription's card and is covered by
    // tests/component/approve-buttons-announce.test.tsx.
    const kinds = [
      {
        kind: "order",
        approve: "Approve payment",
        approved: "Order approved",
        cancelled: "Checkout cancelled",
        token: async () => (await createOrder(request, { amount: "55.00" })).id,
      },
      {
        kind: "subscription",
        approve: "Approve subscription",
        approved: "Subscription approved",
        cancelled: "Subscription not approved",
        token: async () =>
          (
            await createSubscription(request, {
              email: `a11y-result-${Date.now()}@test.example.com`,
            })
          ).id,
      },
      {
        kind: "setup token",
        approve: "Save payment method",
        approved: "Payment method approved",
        cancelled: "Payment method not saved",
        token: async () => {
          const created = await request.post(`${MOCK}/v3/vault/setup-tokens`, {
            headers: await authed(request),
            data: {
              payment_source: {
                paypal: {
                  usage_type: "MERCHANT",
                  experience_context: {
                    vault_instruction: "ON_PAYER_APPROVAL",
                  },
                },
              },
            },
          });
          expect(created.status()).toBe(201);
          return String((await created.json()).id);
        },
      },
    ];

    for (const { kind, approve, approved, cancelled, token } of kinds) {
      for (const outcome of ["approved", "cancelled", "failed"] as const) {
        const label = `/approve for a ${kind}, ${outcome}`;
        const id = await token();
        await page.unrouteAll();
        if (outcome === "failed") {
          // The emulator answers every state of a known token with 200, so
          // the one refusal a buyer meets is a token that no longer
          // resolves (data reset in another tab). The approve Server Action
          // POSTs its token argument to this page; renaming it in flight
          // makes the real action meet that refusal.
          await page.route(/\/approve\?token=/, async (route) => {
            const sent = route.request();
            if (sent.method() === "POST" && sent.headers()["next-action"]) {
              await route.continue({
                postData: (sent.postData() ?? "").replace(id, "A11Y-GONE"),
              });
              return;
            }
            await route.continue();
          });
        }
        await page.goto(`/approve?token=${id}`);

        // Keyboard only: Tab from the top of the page to the choice.
        const target = page.getByRole("button", {
          name: outcome === "cancelled" ? "Cancel and return" : approve,
        });
        await expect(
          page.getByRole("button", { name: approve }),
          `${label}: the button names what is approved`,
        ).toBeVisible();
        await page.keyboard.press("Tab");
        if (outcome === "cancelled") await page.keyboard.press("Tab");
        await expect(target).toBeFocused();

        const result =
          outcome === "failed"
            ? page
                .getByRole("alert")
                .getByRole("heading", { name: "Approval failed", level: 2 })
            : page.getByRole("status").getByRole("heading", {
                name: outcome === "approved" ? approved : cancelled,
                level: 2,
              });
        // Retried: Enter pressed before hydration is swallowed.
        await expect(async () => {
          await page.keyboard.press("Enter");
          await expect(result).toBeFocused({ timeout: 1_000 });
        }).toPass({ timeout: 10_000 });
        if (outcome === "failed") {
          await expect(
            page
              .getByRole("alert")
              .getByRole("button", { name: "Reload page" }),
          ).toBeVisible();
        }
        await expectNoSeriousA11yViolations(page, label);
      }
    }
  });

  test("the keyboard help overlay and the command palette have no serious violations", async ({
    page,
  }) => {
    await page.goto("/dashboard");

    const help = page.getByRole("dialog", { name: /Keyboard shortcuts/ });
    // Retried: a key pressed before hydration is swallowed, exactly as
    // e2e/keyboard.spec.ts handles it.
    await expect(async () => {
      await page.keyboard.press("?");
      await expect(help).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await expectNoSeriousA11yViolations(page, "the keyboard help overlay");

    await page.keyboard.press("Escape");
    await expect(help).not.toBeVisible();

    const palette = page.getByRole("dialog", {
      name: "Search pages, actions, and records",
    });
    // No retry: the header's trigger reports when the ⌘K chord is live, so
    // one press is enough (#135).
    await expect(page.getByRole("button", { name: /Search/ })).toHaveAttribute(
      "data-hydrated",
      "true",
    );
    await page.keyboard.press("ControlOrMeta+k");
    await expect(palette).toBeVisible();
    await expectNoSeriousA11yViolations(page, "the ⌘K command palette");
  });

  test("a docs screenshot opened at full size has no serious violations", async ({
    page,
  }) => {
    // A state a route scan cannot see (#1428): the full-size view is only in
    // the page once its button is pressed.
    await page.goto("/docs/webhooks");
    const enlarge = page.getByRole("button", {
      name: /^The webhook event drawer .* Enlarge$/,
    });
    const dialog = page.getByRole("dialog", {
      name: /^The webhook event drawer/,
    });
    // A press before hydration is lost, so press until the dialog answers.
    await expect(async () => {
      await enlarge.click();
      await expect(dialog).toBeVisible({ timeout: 1_000 });
    }).toPass();
    await expectNoSeriousA11yViolations(page, "the full-size docs screenshot");
  });

  test("the sandbox switcher and its add-a-sandbox sheet have no serious violations", async ({
    page,
  }) => {
    // Two more states axe cannot see from a route on its own (#274): the
    // header's profile menu and the sheet the "+" opens.
    //
    // This server has no profiles: its data dir is wiped on boot with none
    // seeded, and a credential can only come from a stored profile. The menu
    // is therefore addressed by its trigger rather than by a label naming an
    // app, and nothing here counts rows: what is audited is the menu,
    // whatever it happens to list.
    await page.goto("/dashboard");
    // The settled page, heading included: an audit that only waited for
    // <main> could run before the page's <h1> is there, and report it
    // missing against a page that has one (#99).
    await expect(page.locator("main")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

    const face = page.locator(
      '[data-testid="sandbox-switcher"] button[aria-haspopup="menu"]',
    );
    const menu = page.getByRole("menu", { name: "Sandbox apps" });
    // Retried: a click before hydration is swallowed, as elsewhere in this
    // suite.
    await expect(async () => {
      await face.click();
      await expect(menu).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    await expectNoSeriousA11yViolations(page, "the sandbox switcher menu");

    await menu.getByRole("menuitem", { name: "Add sandbox app" }).click();
    const sheet = page.getByRole("dialog", { name: "Add a sandbox app" });
    await expect(sheet).toBeVisible();
    await expectNoSeriousA11yViolations(page, "the add-a-sandbox sheet");

    // The form inside it, from the keyboard alone, with a warn hint up (#843).
    await expectKeyboardRefusalOnShortClientId(
      page,
      sheet.getByTestId("credential-profile-form"),
      "the add-a-sandbox sheet",
    );
  });

  test("Settings > Sandbox's add-a-sandbox form refuses from the keyboard and has no serious violations", async ({
    page,
  }) => {
    // The third surface the shared form is mounted on (#843). This server
    // has no profiles, so the card shows only its Add button.
    await page.goto(settingsUrl("sandbox"));
    const profiles = page.getByTestId("credential-profiles");
    const form = profiles.getByTestId("credential-profile-form");
    // Retried: a click before hydration is swallowed, as elsewhere here.
    await expect(async () => {
      await profiles.getByRole("button", { name: "Add sandbox app" }).click();
      await expect(form).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });

    await expectKeyboardRefusalOnShortClientId(
      page,
      form,
      "Settings > Sandbox with the form open",
    );
  });

  test("the API Explorer's generated request form has no serious violations", async ({
    page,
  }) => {
    // The route loop above audits this page with nothing selected, which is
    // the one state it does not ship a form in. Everything an explorer
    // actually is — labelled inputs built from an OpenAPI schema, a nested
    // fieldset per object, an Add field combobox, a repeatable array — only
    // exists once an operation is chosen. `POST /v2/checkout/orders` is the
    // deepest one PayPal publishes, so it draws every one of those at once.
    await page.goto(
      `/dashboard/explorer?op=${encodeURIComponent("POST /v2/checkout/orders")}`,
    );
    await expect(
      page.getByRole("heading", { name: "Create order", level: 2 }),
    ).toBeVisible();
    await expect(page.getByLabel("intent Required")).toBeVisible();
    await expectNoSeriousA11yViolations(
      page,
      "the API Explorer with an operation selected",
    );

    // The Add field list is a second state axe cannot reach from the route.
    await page.getByLabel("Add field to the request body").click();
    await expect(page.getByRole("listbox")).toBeVisible();
    await expectNoSeriousA11yViolations(page, "the Explorer's Add field list");
  });

  test("the Explorer's expanded response has no serious violations", async ({
    page,
    request,
  }) => {
    // A third state axe cannot reach from a route: the fullscreen body. It
    // only exists after a send, so this audits one against an order the spec
    // creates — the same way the approval interstitial above is reached.
    const order = await createOrder(request, { amount: "42.00" });

    await page.goto(
      `/dashboard/explorer?op=${encodeURIComponent("GET /v2/checkout/orders/{id}")}`,
    );
    await page.getByLabel("id (required)", { exact: true }).fill(order.id);
    await page
      .getByRole("button", { name: "GET /v2/checkout/orders/{id}" })
      .click();
    await expect(page.getByRole("region", { name: "Response" })).toContainText(
      "200",
      { timeout: 15_000 },
    );

    await page.getByRole("button", { name: "Expand Response" }).click();
    await expect(page.getByRole("dialog", { name: "Response" })).toBeVisible();
    await expectNoSeriousA11yViolations(
      page,
      "the Explorer's expanded response",
    );
  });
});
