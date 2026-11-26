import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createClient } from "@libsql/client";
import { test, expect } from "./support/coverage-fixture";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";
import { holdNavigation } from "./support/hold-navigation";
import { waitForSoftNavigation } from "./support/navigation";
import { expectNoSeriousA11yViolations, fitToViewport } from "./support/axe";
import {
  SAMPLE_EMAILS,
  SAMPLE_INVOICES,
  SAMPLE_ORDERS,
  SAMPLE_PAYOUT_BATCHES,
  SAMPLE_SUBSCRIBERS,
} from "@/lib/sample-ids";
import { expectNotAPayPalProjectAtEndOfMain } from "./support/project-status-copy";
import type { Locator, Page } from "@playwright/test";

/**
 * The dashboard shell on a real phone — the `mobile` project, which runs
 * Playwright's Pixel 7 descriptor: 412×839 at a 2.625 device pixel ratio,
 * touch input, a mobile user agent and mobile viewport emulation (#73
 * Part 3).
 *
 * e2e/responsive.spec.ts already covers narrow WIDTHS in desktop Chrome
 * (#91), and this spec deliberately does not repeat it. What a resized
 * desktop window cannot show is here: the meta-viewport/visual-viewport
 * behaviour that mobile emulation turns on, and input that is a TAP rather
 * than a mouse click — a control that only responds to `mousedown` is
 * unreachable on a phone, and no `click()` in the suite would notice.
 *
 * #3 (responsive) has landed, so every dashboard route is held to the same
 * rule with no exceptions: the document never scrolls sideways.
 */

const trigger = (page: Page) =>
  page.getByRole("button", { name: "Open navigation menu" });

const drawer = (page: Page) => page.getByRole("dialog", { name: "Navigation" });

/** Open the drawer by touch, retrying until hydration has caught up. */
async function tapOpenDrawer(page: Page): Promise<void> {
  await expect(async () => {
    await trigger(page).tap();
    await expect(drawer(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

/** Every dashboard route, from the drawer's own navigation. */
async function navRoutes(page: Page): Promise<string[]> {
  const hrefs = await drawer(page)
    .locator("nav a")
    .evaluateAll((links) =>
      links
        .map((a) => (a as HTMLAnchorElement).getAttribute("href") ?? "")
        .filter((href) => href.startsWith("/dashboard")),
    );
  const unique = [...new Set(hrefs)];
  expect(unique.length).toBeGreaterThan(5);
  return unique;
}

test.describe("Dashboard shell on a Pixel 7", () => {
  test("is a touch device with a mobile viewport", async ({ page }) => {
    await page.goto("/dashboard");

    const device = await page.evaluate(() => ({
      touch: "ontouchstart" in window || navigator.maxTouchPoints > 0,
      ratio: window.devicePixelRatio,
      // The meta viewport is what stops a phone rendering the page at 980px
      // and zooming out; without it every assertion below would pass while
      // the text was unreadable.
      viewportMeta: document
        .querySelector('meta[name="viewport"]')
        ?.getAttribute("content"),
      layoutWidth: document.documentElement.clientWidth,
    }));

    expect(device.touch).toBe(true);
    expect(device.ratio).toBeGreaterThan(2);
    expect(device.viewportMeta).toContain("width=device-width");
    // The layout viewport is the device's, not a desktop default.
    expect(device.layoutWidth).toBeLessThan(500);
  });

  test("no dashboard route scrolls the document sideways, and each ends <main> saying it is not a PayPal project", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await tapOpenDrawer(page);
    const routes = await navRoutes(page);
    await page.keyboard.press("Escape");

    for (const route of routes) {
      await page.goto(route);
      await expect(page.locator("main")).toBeVisible();
      const { scrollWidth, innerWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(
        scrollWidth,
        `${route} scrolls the document sideways at ${innerWidth}px on a Pixel 7`,
      ).toBeLessThanOrEqual(innerWidth);
      // #1361: in <main>, not in the rail, so a phone reads it without
      // opening the drawer.
      await expectNotAPayPalProjectAtEndOfMain(page, route);
    }
  });

  // #1218: the subscription page at a phone's width, on both tabs: no axe
  // finding a keyboard or screen-reader user cannot work around, and no
  // sideways scroll from the id, the JSON or the transactions table.
  for (const tab of ["", "?tab=json"]) {
    test(`the subscription page${tab} has no serious violations and no sideways scroll`, async ({
      page,
    }) => {
      const route = `/dashboard/subscriptions/${SAMPLE_SUBSCRIBERS.chen}${tab}`;
      await page.goto(route);
      await expect(
        page.getByRole("heading", { level: 1, name: SAMPLE_SUBSCRIBERS.chen }),
      ).toBeVisible();
      const { scrollWidth, innerWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(scrollWidth, `${route} scrolls sideways`).toBeLessThanOrEqual(
        innerWidth,
      );
      // Below the fold of the scrolling <main>, axe's color-contrast throws
      // on the JSON block instead of checking it (#669, fitToViewport).
      await fitToViewport(page, page.locator("main"));
      await expectNoSeriousA11yViolations(page, `${route} on a Pixel 7`);
    });
  }

  // #1223: every tab of the payment, invoice, payout and customer pages, and
  // the object inspector's not-found answer, at a phone's width: no serious
  // axe finding and no sideways scroll from a long id or the JSON.
  for (const route of [
    ...["", "?tab=json", "?tab=logs", "?tab=events"].flatMap((tab) => [
      `/dashboard/payments/${SAMPLE_ORDERS.chenCaptured}${tab}`,
      `/dashboard/invoices/${SAMPLE_INVOICES.paid}${tab}`,
      `/dashboard/payouts/${SAMPLE_PAYOUT_BATCHES.success}${tab}`,
    ]),
    ...["", "?tab=logs", "?tab=events"].map(
      (tab) =>
        `/dashboard/customers/${encodeURIComponent(SAMPLE_EMAILS.chen)}${tab}`,
    ),
    "/dashboard/inspect/NO-RECORD-1223",
  ]) {
    test(`${route} has no serious violations and no sideways scroll`, async ({
      page,
    }) => {
      await page.goto(route);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      const { scrollWidth, innerWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(scrollWidth, `${route} scrolls sideways`).toBeLessThanOrEqual(
        innerWidth,
      );
      await fitToViewport(page, page.locator("main"));
      await expectNoSeriousA11yViolations(page, `${route} on a Pixel 7`);
    });
  }

  test("the navigation drawer opens, navigates and closes by touch alone", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await tapOpenDrawer(page);

    await expect(trigger(page)).toHaveAttribute("aria-expanded", "true");
    // Webhooks sits in Observe, which starts folded (#1021). Tapping the
    // heading opens it without closing the drawer: only a link does that.
    const observe = drawer(page).getByRole("button", { name: /^Observe/ });
    await observe.tap();
    await expect(observe).toHaveAttribute("aria-expanded", "true");
    await expect(drawer(page)).toBeVisible();
    await drawer(page).getByRole("link", { name: "Webhooks" }).tap();
    await waitForSoftNavigation(page, /\/dashboard\/webhooks/);
    await expect(drawer(page)).toHaveCount(0);

    // …and a tap on the backdrop beside the panel dismisses it again.
    await tapOpenDrawer(page);
    const width = page.viewportSize()!.width;
    await page.touchscreen.tap(width - 12, 420);
    await expect(drawer(page)).toHaveCount(0);
  });

  test("a slow navigation from the drawer is answered after the drawer closes", async ({
    page,
  }) => {
    // The drawer closes on the tap that navigates, which unmounts the link
    // before Next reports it pending, so the drawer's rows hand their
    // navigation to the progress provider instead of reading their own
    // link status (components/layout/navigation-progress.tsx, #1200).
    const navigation = await holdNavigation(page, "/dashboard/webhooks");
    try {
      await page.goto("/dashboard");
      await tapOpenDrawer(page);
      const observe = drawer(page).getByRole("button", { name: /^Observe/ });
      await observe.tap();
      await expect(observe).toHaveAttribute("aria-expanded", "true");
      await drawer(page).getByRole("link", { name: "Webhooks" }).tap();

      await expect(drawer(page)).toHaveCount(0);
      await expect(page.getByTestId("navigation-progress")).toBeVisible();
      await expect(page.getByTestId("navigation-progress-label")).toHaveText(
        "Loading Webhooks",
      );
    } finally {
      navigation.release();
    }
    await waitForSoftNavigation(page, /\/dashboard\/webhooks/);
    await expect(page.getByTestId("navigation-progress")).toBeHidden();
    await expect(page.getByTestId("navigation-progress-label")).toHaveText("");
  });

  test("keeps footer actions reachable by keyboard", async ({ page }) => {
    await page.goto("/dashboard");
    await tapOpenDrawer(page);

    const storeLink = drawer(page).getByRole("link", {
      name: "Open example store in a new tab",
    });
    for (let tab = 0; tab < 40; tab += 1) {
      if (await storeLink.evaluate((link) => link === document.activeElement)) {
        break;
      }
      await page.keyboard.press("Tab");
    }

    await expect(storeLink).toBeFocused();
    await expect(storeLink).toBeInViewport();
  });

  test("every wide table pans inside its own wrapper, not the page", async ({
    page,
  }) => {
    // The three table pages, at device metrics: each table is wider than a
    // phone, so the only acceptable answer is a wrapper that scrolls while
    // the page behind it does not.
    for (const route of [
      "/dashboard/payments",
      "/dashboard/requests",
      "/dashboard/webhooks",
    ]) {
      await page.goto(route);
      await expect(page.getByRole("table").first()).toBeVisible();
      const wrapper = page.locator("div.overflow-x-auto").first();

      const geometry = await wrapper.evaluate((el) => ({
        port: el.clientWidth,
        content: el.scrollWidth,
        viewport: window.innerWidth,
      }));
      expect(
        geometry.port,
        `${route} wrapper is wider than the phone`,
      ).toBeLessThanOrEqual(geometry.viewport);

      await wrapper.evaluate((el) => {
        el.scrollLeft = el.scrollWidth;
      });
      const after = await page.evaluate(() => ({
        documentWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(
        after.documentWidth,
        `${route} widened the document when its table was scrolled`,
      ).toBeLessThanOrEqual(after.innerWidth);
    }
  });

  test("the sandbox switcher opens by tap and stays inside the viewport", async ({
    page,
  }) => {
    // The header's profile menu is a 20rem panel anchored to the right of a
    // 412px screen (#274). Two ways that goes wrong on a phone and nowhere
    // else: a control wired to `mousedown` alone is untappable, and a fixed
    // desktop width pushes the panel off the edge — where the shell's
    // overflow-hidden clips it rather than scrolling to it.
    await page.goto("/dashboard");

    // Addressed by the trigger rather than by a name: this server's data dir
    // is wiped on boot with no profile seeded, and a credential comes only
    // from a stored profile, so there is no app here for an accessible name
    // to mention.
    const face = page.locator(
      '[data-testid="sandbox-switcher"] button[aria-haspopup="menu"]',
    );
    const menu = page.getByRole("menu", { name: "Sandbox apps" });
    await expect(async () => {
      await face.tap();
      await expect(menu).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });

    const panel = (await page.getByTestId("sandbox-menu").boundingBox())!;
    const width = page.viewportSize()!.width;
    expect(panel.x).toBeGreaterThanOrEqual(0);
    expect(panel.x + panel.width).toBeLessThanOrEqual(width);

    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth);

    // And the "+" inside it is reachable by touch: it is the last item of the
    // menu whatever the list above it holds.
    await menu.getByRole("menuitem", { name: "Add sandbox app" }).tap();
    await expect(
      page.getByRole("dialog", { name: "Add a sandbox app" }),
    ).toBeVisible();
  });
});

/**
 * The same header control once the list is long enough to be a problem.
 *
 * The surfaces server boots with zero profiles, and the panel's failure mode
 * only appears past about four: rows run 100–205px depending on how much
 * identity a profile carries, so five of them were 779px of panel hanging off
 * the bottom of the screen with the shell's `overflow-hidden` refusing to
 * scroll to them (#274). The list is therefore seeded into this server's state
 * file and put back afterwards, the way approval-real-return.spec.ts and
 * catalog-lockfile-isolation.spec.ts already borrow their server's state.
 */
test.describe("A long sandbox list on a Pixel 7", () => {
  test.describe.configure({ mode: "serial" });

  const STATE_FILE = `${E2E_DATA_DIRS.surfaces}/state.json`;

  /** Five apps with the identity spread that makes the rows uneven. */
  const SEEDED = [
    {
      id: "phone-one",
      label: "Marketplace sandbox",
      lastTestedAt: "2026-09-01T10:00:00.000Z",
      lastTestOk: true,
      notes: "Subscriptions only",
      accountEmail: "sb-buyer-marketplace@business.example.com",
    },
    { id: "phone-two", label: "Checkout sandbox", appId: null },
    {
      id: "phone-three",
      label: "Marketplace EU staging sandbox account 7",
      lastTestedAt: "2026-08-28T09:15:00.000Z",
      accountEmail: "sb-eu-staging-team-account-99331122@business.example.com",
    },
    {
      id: "phone-four",
      label: "Billing sandbox",
      lastTestedAt: "2026-08-30T12:00:00.000Z",
      lastTestOk: true,
      notes:
        "The billing squad's app: recurring payments and plan revisions, never pointed at the shared marketplace account because the webhooks collide.",
    },
    { id: "phone-five", label: "Chaos rig" },
  ].map((over) => ({
    clientId: `AePhone${"0".repeat(64)}4242`,
    secret: `EPhoneSecret${"0".repeat(58)}9999`,
    createdAt: "2026-01-01T00:00:00.000Z",
    appId: "APP-80W284485P519543T",
    lastTestedAt: null,
    lastTestOk: false,
    notes: null,
    accountEmail: null,
    ...over,
  }));

  let savedState: string | null = null;

  test.beforeAll(() => {
    try {
      savedState = readFileSync(STATE_FILE, "utf8");
    } catch {
      savedState = null;
    }
    const parsed = savedState
      ? JSON.parse(savedState)
      : { dataSource: null, config: {} };
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    writeFileSync(
      STATE_FILE,
      `${JSON.stringify(
        {
          ...parsed,
          config: {
            ...parsed.config,
            credential_profiles: JSON.stringify(SEEDED),
            active_credential_profile: "phone-one",
          },
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
  });

  test.afterAll(() => {
    // Put the server back the way the next spec sharing it expects: zero
    // profiles, no state file at all.
    if (savedState !== null) writeFileSync(STATE_FILE, savedState);
    else rmSync(STATE_FILE, { force: true });
  });

  /** Open the menu by touch, retrying until hydration has caught up. */
  async function tapOpenMenu(page: Page) {
    const face = page.locator(
      '[data-testid="sandbox-switcher"] button[aria-haspopup="menu"]',
    );
    const menu = page.getByRole("menu", { name: "Sandbox apps" });
    await expect(async () => {
      await face.tap();
      await expect(menu).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    return menu;
  }

  test("caps the panel, scrolls the list and keeps + Add sandbox reachable", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const menu = await tapOpenMenu(page);
    await expect(menu.getByRole("menuitemradio")).toHaveCount(5);

    const box = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="sandbox-menu"]')!;
      const list = panel.querySelector('[role="menu"]')!;
      return {
        panelBottom: panel.getBoundingClientRect().bottom,
        innerHeight: window.innerHeight,
        overflowY: getComputedStyle(list).overflowY,
        clientHeight: list.clientHeight,
        scrollHeight: list.scrollHeight,
      };
    });
    // The panel ends on screen…
    expect(box.panelBottom).toBeLessThanOrEqual(box.innerHeight);
    // …because the LIST took the overflow instead of the document.
    expect(box.overflowY).toBe("auto");
    expect(box.scrollHeight).toBeGreaterThan(box.clientHeight);

    // And the entry every "add a sandbox with + in the header" sentence points
    // at is still reachable at the bottom of that list: Playwright scrolls it
    // into view the way a thumb would, then taps it.
    await menu.getByRole("menuitem", { name: "Add sandbox app" }).tap();
    await expect(
      page.getByRole("dialog", { name: "Add a sandbox app" }),
    ).toBeVisible();
    // The panel scrolled, not the page behind it.
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  });

  test("selects a profile from a tap on its identity block", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const menu = await tapOpenMenu(page);

    // The five identity lines under the name, which is the part of a 100–205px
    // row a thumb actually lands on. Only the top 32px used to respond.
    await menu.locator('[data-profile-id="phone-two"] dl').tap();

    // The name carries the MODE as well as the app: this server runs
    // PAYPAL_EMULATOR_OFFLINE=1, and offline a selection decides which app a later
    // sync authenticates as rather than anything on screen, so the switcher
    // says so (components/layout/header/sandbox-switcher.tsx). Without that
    // segment a screen-reader user is told the app and never that nothing it
    // does is reaching PayPal.
    await expect(
      page.locator('[data-testid="sandbox-switcher"] button[aria-haspopup]'),
    ).toHaveAccessibleName(
      /Checkout sandbox, not in use, credentials not verified yet\. PayPal Emulator is using/,
      { timeout: 15_000 },
    );
    await expect(menu).toHaveCount(0);
  });
});

/**
 * The shared pager on a phone, on the page whose hint is the longest unbroken
 * text any pager carries: INVOICING.INVOICE.PAID (#627). At 412px the hint and
 * the controls cannot share one row, and the count line has to be the side
 * that gives way. Before, the controls did: "Page 2 of 2" broke onto three
 * lines and "Next" stacked its arrow under the word.
 *
 * This is a width check, which the header leaves to e2e/responsive.spec.ts,
 * and it lives here anyway for two reasons. The issue's acceptance criterion
 * names this project's viewport, the Pixel 7, not a resized desktop window.
 * And a page 2 needs 150 rows: seeded into the shared offline server
 * (.paypal-emulator-e2e/offline) that responsive.spec.ts runs on, they would page every list
 * for any chromium spec that reads one meanwhile, and the "Invoices list
 * paging" block in invoices.spec.ts fails when it finds more than 100 there
 * before it seeds. The surfaces server this project runs on has its own
 * database, so no chromium spec can see the rows while they exist.
 *
 * Seeded straight into that database the way invoices.spec.ts seeds its own,
 * so there is a page 2 whatever the surfaces seed holds. The numbers take the
 * same `INV-0000-` form, which sorts below the seeded `INV-0001` numbers, so
 * the highest number on file (lib/invoice-store.ts getHighestInvoiceNumber)
 * is never one of these; `M` rather than that block's `P` tells them apart.
 */
test.describe("The Invoices pager on a Pixel 7", () => {
  const DB = `file:${E2E_DATA_DIRS.surfaces}/offline.db`;
  const ID_PREFIX = "INV2-PHONEPAGER";
  /** Enough rows past the 100-row page size for a page 2 on any seed. */
  const SEEDED = 150;

  test.beforeEach(async () => {
    const db = createClient({ url: DB });
    try {
      const rows = [];
      for (let n = 1; n <= SEEDED; n += 1) {
        const id = `${ID_PREFIX}${String(n).padStart(5, "0")}`;
        const at = new Date(Date.UTC(2001, 0, 1) - n * 1000).toISOString();
        rows.push({
          sql: `INSERT INTO invoices (id, number, status, currency, recipient,
                  amount, paid_amount, invoice_date, due_date, created_at,
                  updated_at)
                VALUES (?, ?, 'PAID', 'USD', ?, 40, 40, '2001-01-01',
                  '2001-01-31', ?, ?)`,
          args: [
            id,
            `INV-0000-M${String(n).padStart(4, "0")}`,
            `row-${n}@pager.example.com`,
            at,
            at,
          ],
        });
      }
      await db.batch(rows, "write");
    } finally {
      db.close();
    }
  });

  test.afterEach(async () => {
    const db = createClient({ url: DB });
    try {
      await db.execute({
        sql: "DELETE FROM invoices WHERE id LIKE ?",
        args: [`${ID_PREFIX}%`],
      });
    } finally {
      db.close();
    }
  });

  /** How many rendered lines an element's text occupies. */
  const renderedLines = (target: Locator) =>
    target.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const tops = [...range.getClientRects()]
        .filter((rect) => rect.width > 0)
        .map((rect) => Math.round(rect.top));
      return new Set(tops).size;
    });

  test("the count line wraps and the controls stay on one line each", async ({
    page,
  }) => {
    await page.goto("/dashboard/invoices?page=2");
    const pager = page.getByRole("navigation", {
      name: "invoices pagination",
    });
    const count = pager.getByText("INVOICING.INVOICE.PAID");
    const current = pager.getByText(/^Page 2 of \d+$/);
    const prev = pager.getByRole("link", { name: "Previous", exact: true });
    // By text, not by role: on the last page Next is a disabled span.
    const next = pager.getByText(/^Next\b/);
    await expect(current).toBeVisible();

    expect(await renderedLines(current), "Page 2 of N").toBe(1);
    expect(await renderedLines(prev), "Previous").toBe(1);
    expect(await renderedLines(next), "Next").toBe(1);
    // The squeeze went to the count line instead…
    expect(await renderedLines(count), "count line").toBeGreaterThan(1);

    // …and neither side overflows: the long token breaks inside the count
    // line's own box, and the controls end inside the nav's padding.
    const countOverflow = await count.evaluate(
      (p) => p.scrollWidth - p.clientWidth,
    );
    expect(countOverflow, "count line overflow").toBeLessThanOrEqual(0);
    const contentRight = await pager.evaluate(
      (nav) =>
        nav.getBoundingClientRect().right -
        parseFloat(getComputedStyle(nav).paddingRight),
    );
    const nextBox = (await next.boundingBox())!;
    expect(nextBox.x + nextBox.width).toBeLessThanOrEqual(contentRight + 0.5);
  });
});

/**
 * The first-run wizard's two first choices on a phone (#1017). On a desktop
 * "Start offline instead" sits beside Continue (e2e/setup.spec.ts); a Pixel
 * 7's card is too narrow for both beside Back, so they stack, the offline
 * door above Continue, which is the order Tab reaches them in.
 *
 * /setup is never gated, so this offline surfaces server renders it like a
 * fresh clone would. Nothing here presses the offline door: that writes the
 * data source, and this server is shared with the a11y and WebKit audits.
 */
test.describe("The setup wizard on a Pixel 7", () => {
  test("stacks Start offline instead above Continue on the first two steps", async ({
    page,
  }) => {
    await page.goto("/setup");
    const offline = page.getByRole("button", { name: "Start offline instead" });
    const cont = page.getByRole("button", { name: "Continue" });
    await expect(cont).toHaveAttribute("data-hydrated", "true");

    for (const heading of [
      "Welcome to PayPal Emulator",
      "Create a PayPal app",
    ]) {
      await expect(page.getByRole("heading", { name: heading })).toBeVisible();
      await expect(offline, heading).toHaveCount(1);
      const a = await offline.boundingBox();
      const b = await cont.boundingBox();
      if (!a || !b) {
        throw new Error(
          `${heading}: Start offline instead or Continue has no box`,
        );
      }
      // Stacked: offline above Continue, in one column (their horizontal
      // spans overlap), not squeezed into a row. Any column alignment passes.
      expect(a.y + a.height, heading).toBeLessThanOrEqual(b.y);
      expect(a.x < b.x + b.width && b.x < a.x + a.width, heading).toBe(true);
      const { scrollWidth, innerWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(scrollWidth, heading).toBeLessThanOrEqual(innerWidth);
      await cont.tap();
    }
    await expect(
      page.getByRole("heading", { name: "Add your sandbox" }),
    ).toBeVisible();
  });
});
