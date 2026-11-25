import { test, expect } from "./support/coverage-fixture";
import { holdNavigation } from "./support/hold-navigation";
import { settingsUrl } from "./support/settings";
import { paintedContrast } from "./support/contrast";
import { unfoldNavGroup } from "./support/nav-groups";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { waitForSoftNavigation } from "./support/navigation";
import { expectNotAPayPalProjectAtEndOfMain } from "./support/not-a-paypal-project";
import {
  collapsibleNavGroups,
  NAV_GROUPS_COOKIE,
  navGroups,
  navItems,
  serializeOpenNavGroups,
} from "@/components/layout/nav-items";
import { SAMPLE_EMAILS, SAMPLE_TRANSACTIONS } from "@/lib/sample-ids";
import { MODE_LABEL, OFFLINE_PIN_HINT } from "@/lib/mode-copy";
import type { HealthSummary } from "@/lib/health-summary";

/**
 * First-run experience: the zero-config offline promise — seeded data on
 * every page, offline mode clearly badged, sidebar navigation working.
 *
 * The navigation's health summary is driven from here rather than from
 * paypal-emulator-routes.spec.ts: what it has to agree with is the Health PAGE's own
 * render of the same checks, and that page is part of this shell.
 *
 * @route /api/paypal-emulator/health
 */

test.describe("Dashboard shell & offline mode", () => {
  test("overview loads with seeded data and offline badging", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await expect(
      page.getByRole("main").getByRole("heading", { name: "Overview" }),
    ).toBeVisible();

    // The API target badge reads "Local emulator" (violet), never the sandbox
    await expect(
      page.locator("aside").getByText(MODE_LABEL.offline, { exact: true }),
    ).toBeVisible();
    // The e2e server sets PAYPAL_EMULATOR_OFFLINE=1, so the environment toggle is
    // locked and explains why — no "Switch to Sandbox" action is offered.
    // The reason comes from lib/mode-copy: #298 rewrote it from "pins
    // offline mode" to name the API target, and a hand-copied fragment of
    // it is what went stale here.
    await expect(
      page.locator("aside").getByTitle(OFFLINE_PIN_HINT),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: /Switch to/ })).toHaveCount(
      0,
    );

    // Sync chip shows sample data is loaded, not a fresh real sync
    await expect(
      page.getByRole("button", { name: /Sample data/ }),
    ).toBeVisible();
  });

  test("each Overview list's View all link says which list it opens", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const main = page.getByRole("main");

    // Three links named "View all →" were three identical entries in a
    // screen reader's links list, and the arrow was read as "right arrow"
    // (#866). The names are the visible words, so voice control users can
    // say what they see, and the arrow is drawn but not read.
    for (const [name, href] of [
      ["View all payments", "/dashboard/payments"],
      ["View all webhook events", "/dashboard/webhooks"],
      ["View all activity", "/dashboard/activity"],
    ] as const) {
      await expect(
        main.getByRole("link", { name, exact: true }),
      ).toHaveAttribute("href", href);
    }
    await expect(main.getByRole("link", { name: /→|View all$/ })).toHaveCount(
      0,
    );
  });

  test("the balance card answers from the emulator offline", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const card = page.getByTestId("balance-card");

    // Offline the figure comes from the emulator's reporting handler, which
    // derives it from the payments PayPal Emulator holds — so the card is labelled as
    // emulated rather than presented as an account balance from PayPal.
    await expect(card).toBeVisible();
    await expect(card.getByText("emulator")).toBeVisible();
    await expect(card.getByText(/GET \/v1\/reporting\/balances/)).toBeVisible();
    // A currency and a two-decimal amount, not an error and not a blank. The
    // seeded dataset holds more than one currency and the card lists each of
    // them, so the figures are matched as a set and exactly one carries
    // PayPal's `primary` flag.
    const figures = card.getByText(/^\d[\d,]*\.\d{2} [A-Z]{3}/);
    await expect(figures.first()).toBeVisible();
    await expect(card.getByText("primary")).toHaveCount(1);
    await expect(card.getByText(/available/).first()).toBeVisible();
    await expect(card.getByText(/three hours/)).toBeVisible();
  });

  test("the first Tab is a skip link into main", async ({ page }) => {
    await page.goto("/dashboard");
    // 27 tab stops (sidebar nav, activity links, header controls) stand
    // between the top of the document and the first in-page control, so the
    // skip link has to come first — and be seen once it has focus.
    await expect(
      page.getByRole("main").getByRole("heading", { name: "Overview" }),
    ).toBeVisible();

    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: "Skip to main content" });
    await expect(skip).toBeFocused();
    const box = await skip.boundingBox();
    // sr-only clips it to 1×1; focus has to undo that, not just unhide it.
    expect(box!.width).toBeGreaterThan(60);
    expect(box!.height).toBeGreaterThan(10);

    await page.keyboard.press("Enter");
    await expect(page.getByRole("main")).toBeFocused();
  });

  test("Escape closes the header popovers and gives focus back", async ({
    page,
  }) => {
    await page.goto("/dashboard");

    // The "Sample data" label is client-fetched, so waiting for it also waits
    // for the header to hydrate — a click before that is swallowed.
    const syncChip = page.getByRole("button", { name: /Sample data/ });
    await expect(syncChip).toBeVisible();
    const syncPanel = page.getByText("Data source & sync", { exact: true });
    await expect(async () => {
      await syncChip.click();
      await expect(syncPanel).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });

    await page.keyboard.press("Escape");
    await expect(syncPanel).toHaveCount(0);
    await expect(syncChip).toBeFocused();

    // Same for the relay-mode menu behind the tunnel chip's chevron.
    const chevron = page.getByRole("button", {
      name: "Choose webhook relay mode",
    });
    const menu = page.getByRole("menu", { name: "Webhook relay mode" });
    await expect(async () => {
      await chevron.click();
      await expect(menu).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });

    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(chevron).toBeFocused();
  });

  test("the connect wizard's tabs are tablists the arrow keys drive", async ({
    page,
  }) => {
    await page.goto("/dashboard/connect");
    const steps = page.getByRole("tablist", { name: "Connect steps" });
    const stepTabs = steps.getByRole("tab");
    await expect(stepTabs).toHaveCount(3);
    await expect(stepTabs.first()).toHaveAttribute("aria-selected", "true");

    // Selection follows focus, so this also proves the roving tabindex: the
    // arrow key, not a click, is what selected step 2.
    await expect(async () => {
      await stepTabs.first().focus();
      await page.keyboard.press("ArrowRight");
      await expect(stepTabs.nth(1)).toHaveAttribute("aria-selected", "true", {
        timeout: 1_000,
      });
    }).toPass({ timeout: 10_000 });
    await expect(stepTabs.nth(1)).toBeFocused();
    await expect(stepTabs.first()).toHaveAttribute("aria-selected", "false");

    const panel = page.getByRole("tabpanel");
    await expect(panel).toHaveAttribute(
      "aria-labelledby",
      (await stepTabs.nth(1).getAttribute("id"))!,
    );

    // Back to step 1, which owns the client-flavour group — the second
    // tablist, wired the same way.
    await stepTabs.nth(1).press("ArrowLeft");
    const flavours = page.getByRole("tablist", { name: "Client flavor" });
    const flavourTabs = flavours.getByRole("tab");
    await expect(flavourTabs.first()).toHaveAttribute("aria-selected", "true");
    await flavourTabs.first().press("ArrowRight");
    await expect(flavourTabs.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(flavourTabs.nth(1)).toBeFocused();
  });

  test("the webhook headline says what it measures, and admits when it can't", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    // By the card's own test id, not by the anchor that used to wrap it:
    // #329 turned the card's link into an overlay so the definition button
    // is not nested inside an anchor, so the anchor now holds only the
    // card's accessible name.
    const acceptance = page.getByTestId("stat-card").filter({
      has: page.getByText("Handler Acceptance"),
    });

    // Offline with no forward target: seeded samples are the only deliveries
    // on file and they are fixtures, so there is nothing to measure. It says
    // so, instead of averaging the fixtures into a percentage (the old card
    // read "Webhook Success 75% · Last 30 days" here).
    await expect(acceptance).toContainText("No real deliveries yet");
    // The figure is a word, not a lone dash (#578), and the same phrase the
    // Handler Coverage strip uses when there is nothing to measure.
    await expect(acceptance).toContainText("Not measured");
    await expect(acceptance).not.toContainText("%");
    await expect(acceptance).not.toContainText("Last 30 days");
    await expect(page.getByText("Webhook Success")).toHaveCount(0);
  });

  test("sidebar groups every page and navigates to it", async ({ page }) => {
    await page.goto("/dashboard");
    const rail = page.locator("aside");

    // #1021: Overview, Journeys and Activity always shown, Build & test
    // open, Resources and Observe folded behind their headings until the
    // developer opens them.
    for (const group of collapsibleNavGroups) {
      await expect(rail.getByRole("list", { name: group })).toBeHidden();
      await unfoldNavGroup(rail, group);
    }

    // #445: three labelled sections, each holding its pages in nav order, with
    // the top-level rows above them. The labels come from the list's
    // accessible name, so the grouping is real for a screen reader too.
    //
    // DERIVED from the shared nav list rather than repeated as a literal:
    // this test is about the rail RENDERING what nav-items.ts declares, and a
    // second hand-written copy only breaks every time a page is added (it
    // already went stale twice). The list's own invariants — the grouping
    // #445 asked for, one group per item, unique keys — are asserted against
    // literals in tests/unit/nav-items.test.ts, which is where a claim about
    // the data belongs.
    const groups: Array<[string, string[]]> = navGroups.map((group) => [
      group,
      navItems.filter((item) => item.group === group).map((item) => item.label),
    ]);
    // A rail that rendered nothing would satisfy every assertion below.
    expect(groups.flatMap(([, links]) => links).length).toBeGreaterThan(10);
    for (const [group, links] of groups) {
      await expect(rail.getByText(group, { exact: true })).toBeVisible();
      await expect(
        rail.getByRole("list", { name: group }).getByRole("link"),
      ).toHaveText(
        links.map((label) => {
          // Two rows can append live status text to their label. API
          // Requests appends a new count, and Health appends its status chip
          // and screen-reader summary (#452). Those values have their own
          // behavioral coverage; this assertion is about the rows remaining
          // in the declared group and order.
          if (label === "Health") {
            return /^Health.+\. Health status: .+$/;
          }
          if (label === "API Requests") {
            return /^API Requests(?:\d+\+? new)?$/;
          }
          return new RegExp(`^${label}$`);
        }),
      );
    }

    const pages: Array<[string, string]> = [
      ["Payments", "Payments"],
      ["Subscriptions", "Subscriptions"],
      ["Customers", "Customers"],
      ["Webhooks", "Webhooks"],
      ["Sync History", "Sync History"],
      ["Test Lab", "Test Lab"],
      ["API Explorer", "API Explorer"],
    ];
    for (const [link, title] of pages) {
      await rail.getByRole("link", { name: link, exact: true }).click();
      // The page's own <h1>. The header used to render a second one from its
      // own title map (#94) — the page arriving is now proven by the heading
      // in <main> and by the document title, both of which come from the one
      // label in components/layout/nav-items.ts.
      await expect(
        page.getByRole("main").getByRole("heading", { level: 1 }),
      ).toHaveText(title);
      await expect(page).toHaveTitle(`${title} · PayPal Emulator`);
    }

    // Accounts keeps one home: the page Build & test points at.
    await rail.getByRole("link", { name: "Accounts", exact: true }).click();
    await expect(
      page.getByRole("main").getByRole("heading", { level: 1 }),
    ).toHaveText("Sandbox Accounts");
  });

  test("the rail fits a laptop-height window, with the feed showing and the footer on screen", async ({
    page,
  }) => {
    // #1014: below 944px tall the rail used to outgrow the window. The feed
    // got 0px, the logo bar was squeezed to 25px, and Settings ended up
    // below the bottom edge. 800px is a common laptop browser window; every
    // section unfolded is the tallest the nav can get.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/dashboard");
    const rail = page.locator("aside");
    for (const group of collapsibleNavGroups) {
      await unfoldNavGroup(rail, group);
    }

    const settings = rail.getByRole("link", { name: /^Settings/ });
    await expect(settings).toBeInViewport({ ratio: 1 });
    const logoBar = rail.locator(":scope > div").first();
    expect((await logoBar.boundingBox())?.height).toBe(56);
    await expect(
      rail.getByRole("list", { name: "Recent activity" }).getByRole("link"),
    ).not.toHaveCount(0);
    await expect(
      rail
        .getByRole("list", { name: "Recent activity" })
        .getByRole("link")
        .first(),
    ).toBeInViewport({ ratio: 1 });

    // The nav scrolls inside itself to reach its last row instead.
    const last = rail.getByRole("link", { name: "Sync History" });
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport({ ratio: 1 });
    await expect(settings).toBeInViewport({ ratio: 1 });
  });

  test("opens the example store in a new tab", async ({ page }) => {
    await page.context().route("http://127.0.0.1:2998/", async (route) => {
      await route.fulfill({
        contentType: "text/html",
        body: "<title>Example store</title>",
      });
    });
    await page.goto("/dashboard");

    const paypalEmulatorUrl = page.url();
    const storeLink = page
      .locator("aside")
      .getByRole("link", { name: "Open example store in a new tab" });
    const popupPromise = page.waitForEvent("popup");
    await storeLink.click();
    const store = await popupPromise;

    // The popup's own load, which no earlier call waited for.
    await store.waitForURL("http://127.0.0.1:2998/");
    await expect(page).toHaveURL(paypalEmulatorUrl);
    await store.close();
  });

  test("says when the example store is not running, and drops it once it answers", async ({
    page,
  }) => {
    // The probe is answered here rather than by whatever happens to hold
    // port 2998 on this machine, so both states are deterministic. The
    // route's own verdicts are pinned in tests/unit/example-store.test.ts.
    let reachable = false;
    await page.route("**/api/health/example-store", async (route) => {
      await route.fulfill({ json: { reachable } });
    });
    await page.goto("/dashboard");

    const rail = page.locator("aside");
    const notRunning =
      "Not running. Stop PayPal Emulator, then run npm run demo.";
    const status = rail.getByText(notRunning);
    const storeLink = rail.getByRole("link", {
      name: "Open example store in a new tab",
    });
    await expect(status).toBeVisible();
    await expect(storeLink).toHaveAccessibleDescription(notRunning);
    await expectNoSeriousA11yViolations(page, "store not running");

    // Keyboard only: Tab reaches the link, which carries the status as its
    // description, so the status is heard where the link is.
    let reached = false;
    for (let tab = 0; tab < 40 && !reached; tab += 1) {
      await page.keyboard.press("Tab");
      reached = await storeLink.evaluate(
        (link) => link === document.activeElement,
      );
    }
    expect(reached).toBe(true);
    await expect(storeLink).toBeFocused();

    reachable = true;
    await page.reload();
    await expect(storeLink).toBeVisible();
    await expect(status).toHaveCount(0);
    await expect(storeLink).toHaveAccessibleDescription("");
    await expectNoSeriousA11yViolations(page, "store running");
  });

  test("the activity feed's times are server-stable, then relative", async ({
    page,
    request,
  }) => {
    // #24: the feed used to render `timeAgo(Date.now())` inside a client
    // component, so the server and the browser produced different text
    // whenever a minute ticked between the two renders — a hydration mismatch
    // on every dashboard page. The server now renders the INSTANT (no clock
    // read at all), and the swap to "3m ago" happens in the render after
    // hydration.
    //
    // Asserted on the HTML rather than by sniffing for a warning: a
    // production React build does not log this mismatch, and "no clock-derived
    // text in the server render" is the property that makes it impossible.
    const html = await (await request.get("/dashboard")).text();
    const feedTimes = [...html.matchAll(/<time[^>]*>([^<]+)<\/time>/g)].map(
      (m) => m[1],
    );
    expect(feedTimes.length).toBeGreaterThan(0);
    for (const rendered of feedTimes) {
      expect(rendered).not.toMatch(/ago|just now/i);
    }

    // …and every one of them carries the machine-readable instant it means.
    expect(html).toMatch(/<time dateTime="20\d\d-\d\d-\d\dT/i);

    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    await page.goto("/dashboard");
    const times = page.locator("aside time");
    // The newest seed row is often under a minute old, and since #487 that
    // reads "Just now" rather than "0m ago" — either string proves the
    // post-hydration swap from the rendered instant to a relative age.
    await expect(times.first()).toHaveText(/^(Just now|\d+[mhd] ago)$/);
    expect(
      consoleErrors.filter((t) => /hydrat|#41[89]|#42[35]/i.test(t)),
    ).toEqual([]);
  });

  test("every route titles the tab, renders exactly one h1, says beta in its description and ends <main> saying it is not a PayPal project", async ({
    page,
  }) => {
    // #7: the header's exact-path title map listed ten of the fourteen
    // dashboard routes and fell back to "Dashboard" for the rest — Connect,
    // Catalog, Accounts and Settings, the first four here. Titles now come
    // from `metadata`, built from the labels in components/layout/nav-items.ts.
    // #1361: the line at the end of <main> comes from the dashboard layout,
    // so it reaches every route here, the detail routes the sidebar cannot
    // link to included; the rail test above proves the rail paid nothing.
    // The description is the root layout's, which no dashboard page
    // overrides (the landing page sets its own).
    const routes: Array<[string, string]> = [
      ["/dashboard/connect", "Connect"],
      ["/dashboard/catalog", "Catalog"],
      ["/dashboard/accounts", "Accounts"],
      // Settings stays on the BARE url: it is the one navigation left that
      // proves `/dashboard/settings` with no `?tab=` still renders — one h1,
      // one title, the default tab's sections. Which tab that is, and what a
      // stale `?tab=` does, is e2e/settings-tabs.spec.ts.
      ["/dashboard/settings", "Settings"],
      ["/dashboard", "Overview"],
      ["/dashboard/requests", "API Requests"],
      ["/dashboard/logs", "Sync History"],
      // Resource-aware detail titles: "Payments" three times over would tell
      // a developer with three payments open nothing.
      [
        `/dashboard/payments/${SAMPLE_TRANSACTIONS.completed}`,
        `Payment ${SAMPLE_TRANSACTIONS.completed}`,
      ],
      [
        `/dashboard/customers/${encodeURIComponent(SAMPLE_EMAILS.chen)}`,
        `Customer ${SAMPLE_EMAILS.chen}`,
      ],
    ];

    for (const [route, title] of routes) {
      await page.goto(route);
      await expect(page).toHaveTitle(`${title} · PayPal Emulator`);
      // Exactly one: the header's copy is gone, so each page ships its own.
      await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
      await expect(page.locator('meta[name="description"]')).toHaveAttribute(
        "content",
        "Local developer dashboard for PayPal integrations, in beta.",
      );
      await expectNotAPayPalProjectAtEndOfMain(page, route);
    }
  });

  test("a dashboard navigation paints the skeleton at the size of the content", async ({
    page,
    baseURL,
  }) => {
    // app/dashboard/layout.tsx is force-dynamic, so every child page reads
    // SQLite before it renders anything; app/dashboard/loading.tsx is what
    // Next streams into that window (#99). Two things make this assertion
    // worth having: the fallback has to actually appear, and it has to
    // occupy the box the content will — so the sizes are measured off the
    // real Overview and Payments first, not written down as constants.
    //
    // 1440×900 is the width the skeleton's sizes were measured at, and the
    // widest one the dashboard has a fixed layout for: narrower than this,
    // a card's subtitle and a table cell wrap, and how far they wrap is a
    // property of the row's data that no generic skeleton can know.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/dashboard");
    const overviewTitle = page
      .getByRole("main")
      .getByRole("heading", { name: "Overview" });
    await expect(overviewTitle).toBeVisible();
    const titleTop = (await overviewTitle.boundingBox())!.y;
    // The Completed Payments StatCard, by its own test id. It used to be
    // found as the first link to /dashboard/payments, which stopped meaning
    // the card twice over in #329: the card's link became an inset overlay,
    // and the "How these are calculated" disclosure above the cards gained
    // its own link to Payments, so `.first()` measured that instead and
    // reported a height of 0.
    const cardHeight = (await page
      .getByTestId("stat-card")
      .filter({ has: page.getByText("Completed Payments") })
      .first()
      .boundingBox())!.height;

    await page.goto("/dashboard/payments");
    await expect(
      page.getByRole("main").getByRole("heading", { name: "Payments" }),
    ).toBeVisible();
    const headHeight = (await page
      .getByRole("main")
      .locator("thead tr")
      .boundingBox())!.height;
    // What a row measures depends on what it carries — a refund sub-line, an
    // event code, the action buttons — so the skeleton's row is asserted to
    // sit inside the range the real rows span, not to equal one of them.
    const rowHeights = await page
      .getByRole("main")
      .locator("tbody tr")
      .evaluateAll((rows) =>
        rows.map((row) => row.getBoundingClientRect().height),
      );

    // Hold the navigation payload — never the prefetch, which is what carries
    // the fallback to the client — so the fallback is what is on screen while
    // the assertions below run.
    //
    // Held until this test lets go, rather than for a fixed two seconds, and
    // that is the second half of the #380 fix. A timed hold makes the state
    // under test expire on a clock the assertions do not share: `toBeVisible`
    // alone polls for 5s, so a 2s hold had the observation window outliving
    // the thing it observed, and on a machine loaded enough to delay React's
    // commit of the fallback past the 2s mark the skeleton could never appear
    // — `element(s) not found`, with 3s of the window still to run and the
    // real page already on screen. The gate makes the window a consequence of
    // the assertions instead of a race against them, and it saves the suite
    // the two seconds it used to spend waiting.
    //
    // Installed BEFORE the navigation below, and that order is load bearing
    // rather than incidental: with it installed afterwards the wait below
    // hung in 15 of 30 runs under load, and moving it up here made the same
    // 30 green. What differs is that interception is otherwise switched on
    // in the middle of the prefetch burst it has to observe. The mechanism
    // is measured, not explained: the http cache the `page.route` note in
    // node_modules/playwright-core/types/types.d.ts warns about is NOT the
    // explanation, because the shell response carries `Cache-Control:
    // private, no-cache, no-store`. So leave this where it is rather than
    // tidying it back down beside the click it reads as belonging to.
    const navigation = await holdNavigation(page, "/dashboard/payments");

    // The click below can only paint a fallback that is already on the
    // client, so the rail's prefetch of /dashboard/payments has to have
    // landed before it. A dynamic route is prefetched as "layout to first
    // loading boundary" (node_modules/next/dist/docs/01-app/02-guides/
    // prefetching.md, "Prefetching static vs. dynamic routes"), and that
    // shell IS this skeleton. Next prefetches the rail's in-viewport links
    // through one small task queue (same doc, "Prefetch scheduling"), so on a
    // loaded machine Payments' turn can come after the click — and a click
    // that beats it has nothing to stream: the navigation waits out the hold
    // above and swaps the real page straight in, which is `element(s) not
    // found` for the whole expect window below rather than a late skeleton.
    //
    // Which request carries it was measured rather than assumed, by holding
    // one flavor at a time and counting the fallback: hold this `/_tree`
    // segment prefetch and the skeleton never appears, hold the
    // `metadata-only` prefetch beside it and nothing changes. The `next-url`
    // condition pins the response to the document that issued it. On 16.3.4
    // the `/_tree` condition alone already excludes the other prefetch this
    // path sees, which is `metadata-only`, so `next-url` is a pin against a
    // future shape rather than a filter earning its keep today. Registered
    // before the navigation because the shell CAN land before `goto`
    // resolves: traced both ~100ms before and 19ms after, on the same
    // machine, so a wait set up afterwards is a coin toss. A Next upgrade
    // that renames these headers makes this time out here, naming the
    // prefetch, instead of failing as an absent skeleton three lines later.
    //
    // That measurement is this route's. Accounts and Sandboxes, which have
    // their own loading.tsx, see a different second prefetch, and waiting on
    // their `/_tree` alone committed an empty main: see `loadingShellLanded`
    // in e2e/support/hold-navigation.ts (#864).
    const paymentsShell = page.waitForResponse(
      (response) => {
        const headers = response.request().headers();
        return (
          new URL(response.url()).pathname === "/dashboard/payments" &&
          headers["next-router-prefetch"] === "1" &&
          headers["next-router-segment-prefetch"] === "/_tree" &&
          headers["next-url"] === "/dashboard"
        );
      },
      // Short of the test's own budget deliberately. A waiter that dies with
      // the test reports `Test timeout of 30000ms exceeded` and names
      // nothing, and this step is the one most likely to be what broke.
      { timeout: 15_000 },
    );

    // Resources open from the first paint, so the Payments row is on screen
    // and Next prefetches it the way it does in an open rail (#1021).
    if (!baseURL) throw new Error("playwright.config.ts sets a baseURL");
    await page.context().addCookies([
      {
        name: NAV_GROUPS_COOKIE,
        value: serializeOpenNavGroups(new Set(["Resources"])),
        url: baseURL,
      },
    ]);
    await page.goto("/dashboard");
    await expect(overviewTitle).toBeVisible();
    // Headers, deliberately, not the body. Waiting for the body as well —
    // `await (await paymentsShell).finished()` — reads as the stricter
    // choice, because Next fulfills the route cache entry only once it has
    // buffered the body. It hangs: Next cancels these prefetches once it has
    // drained them, so CDP reports `loadingFailed net::ERR_ABORTED
    // canceled=true` for most of them (33 of 49 in one traced run), and
    // Playwright resolves `finished()` on `requestFinished` only, never on
    // `requestFailed`. That line timed out in 28 of 30 runs and took the
    // repeat run from 4.5 to 18 minutes. The gap it reaches for is real and
    // does not bite here: the 384-byte body lands 0.7ms behind its headers
    // and ~20ms before the click, several renderer round trips clear. If it
    // ever has to be closed, the primitive is a `requestfinished` plus
    // `requestfailed` listener, not `finished()`.
    await paymentsShell;

    await page
      .locator("aside")
      .getByRole("link", { name: "Payments", exact: true })
      .click();

    const skeleton = page.getByTestId("dashboard-loading");
    await expect(skeleton).toBeVisible();
    // No `aria-busy` on the status root: Chromium fires no live-region event
    // for a change inside a busy live root, so the label would go unspoken,
    // and a fallback unmounts rather than clearing it (#855).
    await expect(skeleton).not.toHaveAttribute("aria-busy");
    // A screen reader hears which page is loading, and nothing else: the
    // bars carry no name (#855).
    await expect(skeleton).toHaveRole("status");
    await expect(skeleton).toHaveText("Loading Payments");
    await expectNoSeriousA11yViolations(page, "the dashboard skeleton");

    // No layout shift: the title starts on the same pixel row, and the card
    // and table shells are the height the real ones measure.
    expect(
      (await skeleton.getByTestId("dashboard-loading-title").boundingBox())!.y,
    ).toBe(titleTop);
    expect(
      (await skeleton
        .getByTestId("dashboard-loading-card")
        .first()
        .boundingBox())!.height,
    ).toBe(cardHeight);
    // The real head row is a `<tr>` under `border-collapse: collapse`, so its
    // box carries half of the shared 1px border and measures x.5; the
    // skeleton's pinned height can only be a whole pixel.
    const skeletonHead = (await skeleton
      .getByTestId("dashboard-loading-head")
      .boundingBox())!.height;
    expect(Math.abs(skeletonHead - headHeight)).toBeLessThanOrEqual(1);
    const skeletonRow = (await skeleton
      .getByTestId("dashboard-loading-row")
      .first()
      .boundingBox())!.height;
    expect(skeletonRow).toBeGreaterThanOrEqual(Math.min(...rowHeights));
    expect(skeletonRow).toBeLessThanOrEqual(Math.max(...rowHeights));

    // …and it gives way to the page it stood in for, once the payload it has
    // been standing in for is allowed through.
    navigation.release();
    await expect(
      page.getByRole("main").getByRole("heading", { name: "Payments" }),
    ).toBeVisible({ timeout: 15_000 });
    await expect(skeleton).toHaveCount(0);
  });

  // The two routes with a loader of their own (#855). Each is a status region
  // whose visible line is what a screen reader announces, and each is audited
  // in that state, with the navigation held the way the Payments test above
  // holds it. The click can only paint a loader a prefetch already brought,
  // and Next prefetches only a row it can see, so the row is scrolled into the
  // rail's view first: Sandboxes sits in Observe, below the rail's fold.
  for (const { link, path, line } of [
    { link: "Accounts", path: "/dashboard/accounts", line: "Loading Accounts" },
    {
      link: "Sandboxes",
      path: "/dashboard/sandboxes",
      line: "Loading local sandbox snapshots.",
    },
  ]) {
    test(`the ${link} loader is a status region announcing its line`, async ({
      page,
      baseURL,
    }) => {
      const navigation = await holdNavigation(page, path);
      if (!baseURL) throw new Error("playwright.config.ts sets a baseURL");
      await page.context().addCookies([
        {
          name: NAV_GROUPS_COOKIE,
          value: serializeOpenNavGroups(new Set(["Observe"])),
          url: baseURL,
        },
      ]);
      try {
        await page.goto("/dashboard");
        await expect(
          page.getByRole("main").getByRole("heading", { level: 1 }),
        ).toBeVisible();
        const row = page
          .locator("aside")
          .getByRole("link", { name: link, exact: true });
        await row.scrollIntoViewIfNeeded();
        await expect
          .poll(navigation.loadingShellLanded, {
            message: `the ${link} loading shell was prefetched`,
            timeout: 15_000,
          })
          .toBe(true);
        await row.click();

        const loader = page.getByRole("main").getByRole("status");
        await expect(loader).toHaveText(line);
        // Not busy, for the reason the Payments skeleton test gives.
        await expect(loader).not.toHaveAttribute("aria-busy");
        await expectNoSeriousA11yViolations(page, `the ${link} loader`);
      } finally {
        navigation.release();
      }
    });
  }

  test("health page and navigation report the same offline checks", async ({
    page,
    request,
  }) => {
    await page.goto("/dashboard/health");
    await expect(page.getByText(`${MODE_LABEL.offline} active`)).toBeVisible();
    await expect(page.getByText("PayPal API emulator")).toBeVisible();
    // The emulator reachability check makes a real request and passes
    await expect(page.getByText(/Token endpoint responded in/)).toBeVisible();
    // Connect hands an app the recording proxy, so no Health copy may name
    // the emulator's unrecorded direct route as the URL the app calls (#1078).
    await expect(page.getByRole("main")).not.toContainText("/api/mock");

    // The delivery check reports what it measured over REAL deliveries and
    // nothing else. Seeded samples arrive pre-marked delivered/failed, and
    // this check used to read "Failing — 1 of 7 forwarded events rejected by
    // your handler" off them, on a machine with no forward target at all.
    const deliveries = page
      .locator("div")
      .filter({ hasText: /^Recent webhook deliveries/ })
      .first();
    await expect(deliveries).toContainText(
      /No real deliveries yet|No forward attempts in the last \d+ real deliveries/,
    );
    await expect(deliveries).not.toContainText("rejected by your handler");

    const response = await request.get("/api/paypal-emulator/health");
    expect(response.status()).toBe(200);
    const summary = (await response.json()) as HealthSummary;

    // The endpoint is a second reader of the same checks, so the three
    // numbers it serves have to be the three numbers this page rendered
    // server-side. Read off the page rather than off the response, or the
    // assertion only proves the response equals itself.
    for (const [label, count] of [
      ["Passing", summary.pass],
      ["Warnings", summary.warn],
      ["Failing", summary.fail],
    ] as const) {
      const card = page
        .getByRole("main")
        .locator("div")
        .filter({ hasText: new RegExp(`^${label}\\d+$`) })
        .first();
      await expect(card).toHaveText(`${label}${count}`);
    }

    const visibleBadge =
      summary.fail > 0
        ? `${summary.fail} fail`
        : summary.warn > 0
          ? `${summary.warn} warn`
          : `${summary.pass} pass`;
    const warnings = `${summary.warn} warning${summary.warn === 1 ? "" : "s"}`;
    const healthLink = page.locator("aside").getByRole("link", {
      name: new RegExp(
        `Health.*${summary.pass} passing, ${warnings}, ${summary.fail} failing`,
      ),
    });
    await expect(healthLink).toContainText(visibleBadge);
  });

  test("sync history records the sample-data seed", async ({ page }) => {
    await page.goto("/dashboard/logs");
    await expect(
      page.getByRole("main").getByRole("heading", { name: "Sync History" }),
    ).toBeVisible();
  });

  test("the dashboard runs clean under the CSP", async ({ page }) => {
    // The dashboard renders internet-supplied strings (webhook bodies and
    // their headers), which is why the policy exists — but it also holds an
    // open SSE connection and calls server actions, all of which have to
    // still be allowed by connect-src 'self'.
    const refusals: string[] = [];
    page.on("console", (msg) => {
      if (/Content Security Policy|Refused to/i.test(msg.text()))
        refusals.push(msg.text());
    });
    // The SSE stream is opened by the header's mount effect, after hydration
    // (components/layout/header/index.tsx), so its response says both that
    // the page got that far and that connect-src let the stream through. A
    // refused stream never gets one, which is why the wait below also ends
    // on a refusal.
    let streamOpened = false;
    page.on("response", (res) => {
      if (new URL(res.url()).pathname === "/api/paypal-emulator/stream")
        streamOpened = true;
    });

    const res = await page.goto("/dashboard");
    expect(res?.headers()["content-security-policy"]).toContain(
      "connect-src 'self'",
    );
    expect(res?.headers()["x-content-type-options"]).toBe("nosniff");

    await expect(
      page.getByRole("main").getByRole("heading", { name: "Overview" }),
    ).toBeVisible();
    // Positive settle signals instead of a fixed beat (#535): hydration has
    // run its mount effects once the search trigger reports itself live, and
    // the stream's response says the connection was allowed.
    await expect(page.getByRole("button", { name: /Search/ })).toHaveAttribute(
      "data-hydrated",
      "true",
    );
    await expect.poll(() => streamOpened || refusals.length > 0).toBe(true);
    expect(refusals).toEqual([]);
  });

  test("secondary text meets AA contrast against what it sits on", async ({
    page,
  }) => {
    // The audit for issue #36 measured the old zinc-500 token at 3.67:1 on a
    // zinc-900 table and 4.12:1 on the zinc-950 page — both below AA for
    // normal text. Measure the composited result in a real browser rather
    // than trusting the class name: Tailwind v4 emits oklch, so the numbers
    // only exist once the engine has resolved and painted them.
    await page.goto("/dashboard/customers");

    const header = page.getByRole("columnheader", { name: "Customer" });
    const subtitle = page.getByText(
      "All customers derived from payments and subscriptions.",
    );
    await expect(header).toBeVisible();
    await expect(subtitle).toBeVisible();

    const headerRatio = await paintedContrast(header);
    const subtitleRatio = await paintedContrast(subtitle);
    expect(
      headerRatio,
      `table header contrast is ${headerRatio}:1`,
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      subtitleRatio,
      `page subtitle contrast is ${subtitleRatio}:1`,
    ).toBeGreaterThanOrEqual(4.5);
  });

  test("unknown routes render the branded 404", async ({ page }) => {
    await page.goto("/definitely-not-a-page");
    await expect(page.getByText("This page doesn't exist")).toBeVisible();
    await page.getByRole("link", { name: "Back to the dashboard" }).click();
    await waitForSoftNavigation(page, /\/dashboard$/);
  });

  test("the metric labels state the sync window they came from", async ({
    page,
  }) => {
    // Set the window through the UI, then read it back off the Overview and
    // Sync History: the labels are only honest if they are DERIVED from the
    // same `sync_days` the next sync will use. The old Overview read
    // "Captured payments, all time" over a table every sync replaces.
    async function setSyncWindow(days: string) {
      await page.goto(settingsUrl("webhooks"));
      const input = page.getByRole("spinbutton").first();
      await input.fill(days);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByRole("button", { name: "Saved ✓" })).toBeVisible();
    }

    try {
      await setSyncWindow("14");

      await page.goto("/dashboard");
      // Offline mode's rows are the seeded samples, not a date window — the
      // scope line says which, rather than claiming a period.
      const chip = page.getByText(/Revenue & payments:/);
      await expect(chip).toContainText("Sample data");

      // The revenue card no longer claims a period at all: its subtitle says
      // what the figure IS, and "all time" survives only on the subscriber
      // count, whose table a sync never replaces.
      await expect(page.getByText("Captured payments, all time")).toHaveCount(
        0,
      );
      await expect(
        page.getByText(/, currencies kept separate|Captured, including any/),
      ).toBeVisible();
      await expect(page.getByText("All plans · all time")).toBeVisible();

      // The window itself: stated in full, and reflecting what was just saved.
      await page.getByText("How these are calculated").click();
      const definitions = page
        .getByRole("group")
        .getByText(/A real sync fetches the last/);
      await expect(definitions).toContainText("last 14 days");
      await expect(definitions).toContainText("Settings → Sync window");

      // Sync History says the same thing in the same words, and its "all
      // time" counters are now a COUNT over every recorded run rather than
      // the length of the page it lists.
      await page.goto("/dashboard/logs");
      await expect(page.getByRole("main")).toContainText(
        "Each transaction sync fetches the last 14 days",
      );
      // Offline mode's stored rows are seeded samples, so the snapshot
      // heading must not claim they are a date window either.
      await expect(
        page.getByRole("heading", {
          name: /Current snapshot · seeded sample rows, not a date window/,
        }),
      ).toBeVisible();
      await expect(
        page.getByText("All time · every run recorded"),
      ).toBeVisible();

      // A different window has to move the label, or it is a constant.
      await setSyncWindow("3");
      await page.goto("/dashboard/logs");
      await expect(page.getByRole("main")).toContainText(
        "Each transaction sync fetches the last 3 days",
      );
    } finally {
      // The suite shares one database per server; leave the default behind.
      await setSyncWindow("7");
    }
  });
});
