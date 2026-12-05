import type { Locator } from "@playwright/test";
import { expect, test } from "./support/coverage-fixture";
import { FEATURE_AREAS, FEATURES } from "@/lib/features";
import { HAND_MAINTAINED_ROUTES } from "../tests/support/hand-maintained-routes";
import { appPageRoutes } from "./support/routes";
import {
  expectSameDocumentURL,
  waitForSoftNavigation,
} from "./support/navigation";
import { BETA_SENTENCE } from "./support/project-status-copy";
import { DOCS_SCREENSHOT_SIZE } from "@/lib/docs-screenshots";

/**
 * The built-in MDX docs: every page renders with its own chrome, the nav
 * works, and the content carries the load-bearing tables.
 */

const PAGES: Array<[string, string]> = [
  ["/docs", "PayPal Emulator"],
  ["/docs/features", "Every feature"],
  ["/docs/modes", "Modes"],
  ["/docs/mobile", "Phones, simulators and CI"],
  ["/docs/keyboard", "Keyboard shortcuts"],
  ["/docs/guides/point-your-app", "Point your app at it"],
  ["/docs/guides/test-your-webhook-handler", "Test your webhook handler"],
  ["/docs/guides/run-in-ci", "Run in CI"],
  ["/docs/guides/troubleshooting", "Troubleshooting"],
  ["/docs/guides/vs-code", "VS Code recipe"],
  ["/docs/configuration", "Configuration"],
  ["/docs/emulator", "Emulator API coverage and behavior"],
  ["/docs/log-in-with-paypal", "Log in with PayPal"],
  ["/docs/compatibility", "Compatibility evidence"],
  ["/docs/failure-simulation", "Failure simulation"],
  ["/docs/subscriptions", "Subscriptions"],
  ["/docs/disputes", "Disputes"],
  ["/docs/webhooks", "Tunnel, forwarding & verification"],
  ["/docs/scenarios", "Scripted scenarios"],
  ["/docs/journeys", "Recorded journeys"],
  ["/docs/workflows", "Workflows"],
  ["/docs/catalog", "Catalog-as-code"],
  ["/docs/api-proxy", "Recording API proxy"],
  ["/docs/cassettes", "Cassettes: record & replay"],
  ["/docs/mcp", "MCP server"],
  ["/docs/control-api", "Control API"],
  ["/docs/examples/nextjs-checkout", "Next.js checkout example"],
  ["/docs/examples/nextjs-subscriptions", "Next.js subscriptions example"],
  ["/docs/examples/paypal-v6-sample", "PayPal's v6 web SDK sample, offline"],
  ["/docs/examples/nextjs-login", "Next.js login example"],
  ["/docs/examples/supabase-login", "Supabase Auth with PayPal Sandbox"],
];

/** The nav's groups, in the order a reader meets them (#1259). */
const NAV_GROUPS = ["Get started", "Guides", "Reference", "Internals"];

/** Every docs route the app serves: the population the nav must cover once each. */
const DOCS_ROUTES = appPageRoutes().filter(
  (route) => route === "/docs" || route.startsWith("/docs/"),
);

/**
 * The nav's groups as rendered, each with the hrefs it lists. A group is a
 * list named for its label, so this reads what a screen reader announces.
 */
async function navGroups(nav: Locator) {
  return nav.locator("ul").evaluateAll((lists) =>
    lists.map((list) => ({
      name: list.getAttribute("aria-label"),
      hrefs: [...list.querySelectorAll("a")].map((a) => a.getAttribute("href")),
    })),
  );
}

/**
 * Four groups in order, every docs route exactly once, nothing else. Shared
 * by the desktop sidebar and the phone disclosure, which render the same nav.
 */
async function expectGroupedNav(nav: Locator) {
  const groups = await navGroups(nav);
  expect(groups.map((group) => group.name)).toEqual(NAV_GROUPS);
  const hrefs = groups.flatMap((group) => group.hrefs);
  expect(new Set(hrefs).size, "a docs route is listed twice").toBe(
    hrefs.length,
  );
  expect([...hrefs].sort()).toEqual([...DOCS_ROUTES].sort());
  for (const title of NAV_GROUPS) {
    await expect(nav.getByText(title, { exact: true })).toBeVisible();
  }
}

test.describe("Docs", () => {
  test("every docs page renders its heading", async ({ page }) => {
    for (const [path, heading] of PAGES) {
      await page.goto(path);
      await expect(
        page.getByRole("heading", { level: 1, name: heading }),
      ).toBeVisible();
    }
  });

  test("the first Tab is a skip link into main", async ({ page }) => {
    await page.goto("/docs");
    await expect(
      page.getByRole("heading", { level: 1, name: "PayPal Emulator" }),
    ).toBeVisible();

    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: "Skip to main content" });
    await expect(skip).toBeFocused();
    const box = await skip.boundingBox();
    expect(box).not.toBeNull();
    if (!box) throw new Error("Focused skip link has no bounding box");
    expect(box.width).toBeGreaterThan(60);
    expect(box.height).toBeGreaterThan(10);

    await page.keyboard.press("Enter");
    await expect(page.getByRole("main")).toBeFocused();
  });

  // The docs index is one of the two screens a cloned-and-running developer
  // reads first, so it carries the trademark line too (#1026). Once: it is a
  // callout under the intro, not page chrome repeated on every docs page.
  // No "open-source" in it while #899 decides whether PayPal Emulator may say that.
  test("the docs index says once that PayPal Emulator is not affiliated with PayPal", async ({
    page,
  }) => {
    await page.goto("/docs");
    const disclaimer = page.getByText("Not affiliated with PayPal.");
    await expect(disclaimer).toHaveCount(1);
    await expect(disclaimer).toBeVisible();
    const callout = page.locator("blockquote", { has: disclaimer });
    await expect(callout).toContainText(
      "is not endorsed by, sponsored by, or associated with PayPal, Inc.",
    );
    await expect(callout).not.toContainText(/open.source/i);

    await page.goto("/docs/modes");
    await expect(page.getByText("Not affiliated with PayPal.")).toHaveCount(0);
  });

  // The docs index says beta in its own callout, under the trademark one
  // (#1361 item 8), and only there: like the trademark line, it is not page
  // chrome repeated on every docs page.
  test("the docs index says once, in its own callout, that PayPal Emulator is in beta", async ({
    page,
  }) => {
    await page.goto("/docs");
    const callouts = page.locator("blockquote", {
      has: page.getByText("Beta.", { exact: true }),
    });
    await expect(callouts).toHaveCount(1);
    await expect(callouts).toBeVisible();
    await expect(callouts).toContainText(BETA_SENTENCE);
    await expect(callouts).not.toContainText("Not affiliated with PayPal.");
    await expect(page.getByText(BETA_SENTENCE)).toHaveCount(1);

    await page.goto("/docs/modes");
    await expect(page.getByText(BETA_SENTENCE)).toHaveCount(0);
  });

  test("the docs nav navigates and marks the active page", async ({ page }) => {
    await page.goto("/docs");
    const nav = page.getByRole("navigation", { name: "Documentation" });
    await nav.getByRole("link", { name: "Failure simulation" }).click();
    await waitForSoftNavigation(page, /\/docs\/failure-simulation/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Failure simulation" }),
    ).toBeVisible();
    await expect(nav.locator("a[aria-current]")).toHaveCount(1);
    await expect(
      nav.getByRole("link", { name: "Failure simulation" }),
    ).toHaveAttribute("aria-current", "page");
    // The magic-amounts table renders as an actual table — cell roles only
    // exist if GFM pipe tables were parsed (they aren't in core MDX).
    await expect(
      page.getByRole("cell", { name: "Instrument declined" }),
    ).toBeVisible();
    await expect(
      page.getByText("x-paypal-emulator-idempotent-replay: 1"),
    ).toBeVisible();
  });

  // The nav labels where to start (#1028): the quick start is the docs index,
  // so its entry is the first one and the only one marked current there.
  test("the docs nav opens on the quick start", async ({ page }) => {
    await page.goto("/docs/modes");
    const nav = page.getByRole("navigation", { name: "Documentation" });
    const first = nav.getByRole("link").first();
    await expect(first).toHaveText("Quick start");
    await first.click();
    await waitForSoftNavigation(page, /\/docs$/);
    await expect(nav.locator("a[aria-current]")).toHaveCount(1);
    await expect(first).toHaveAttribute("aria-current", "page");
  });

  // Grouped by what the reader came to do (#1259), and still complete: a
  // page missing from the nav, or listed in two groups, fails here.
  test("the docs nav groups every page once under four labels", async ({
    page,
  }) => {
    expect(DOCS_ROUTES.length).toBeGreaterThan(20);
    await page.goto("/docs/guides/run-in-ci");
    const nav = page.getByRole("navigation", { name: "Documentation" });
    await expectGroupedNav(nav);
    await expect(nav.locator("a[aria-current]")).toHaveCount(1);
    await expect(nav.getByRole("link", { name: "Run in CI" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(
      nav
        .getByRole("list", { name: "Guides" })
        .getByRole("link", { name: "Run in CI" }),
    ).toBeVisible();
  });

  // What to do when stuck lives on one page organized by symptom (#1250).
  // The entries that used to close /docs/modes and /docs/mcp moved there,
  // and both pages keep their Troubleshooting heading so old links land.
  test("the troubleshooting guide holds every moved entry, and the old anchors still land", async ({
    page,
  }) => {
    await page.goto("/docs/guides/troubleshooting");
    const article = page.getByRole("article");
    const entries = await article.locator("h3").allInnerTexts();
    // Named rather than counted, so a failure says which symptom went
    // missing: the seven from /docs/modes and the ten from /docs/mcp.
    for (const moved of [
      "Saving a sandbox app says the credentials were refused",
      "My app gets invalid_client after switching to the sandbox",
      "My app's calls do not appear on API Requests",
      "Payments is empty after enabling Transaction Search",
      "Webhook verification says FAILURE",
      "Forwarding attempts show no answer",
      "Which sandbox account approves an order",
      "Bare 404 from the MCP endpoint",
      "403 from the MCP endpoint",
      "400 Unsupported MCP-Protocol-Version",
      "capture_order says the order has not been approved by the buyer",
      "A tool call fails with Unknown argument",
      "The agent created something in the sandbox but a list is empty",
      "sync refuses with parked in offline mode",
      "sync or set_mode says No sandbox credentials",
      "PAYPAL_EMULATOR_OFFLINE=1 pins offline mode",
      "PayPal's server answers The token passed in was not found in the system",
    ]) {
      expect(entries, moved).toContain(moved);
    }

    for (const path of ["/docs/modes", "/docs/mcp"]) {
      await page.goto(`${path}#troubleshooting`);
      const heading = page
        .getByRole("article")
        .getByRole("heading", { level: 2, name: "Troubleshooting" });
      await expect(heading).toHaveId("troubleshooting");
      await expect(heading).toBeInViewport();
      await expect(
        heading
          .locator("xpath=following-sibling::*[1]")
          .getByRole("link", { name: /troubleshooting guide/ }),
      ).toHaveAttribute("href", /^\/docs\/guides\/troubleshooting/);
    }
  });

  // The guides render Connect's own snippets (#1233), each with a copy chip
  // named for its card, so the cards on one page can be told apart.
  test("the point your app guide renders Connect's snippets with named copy buttons", async ({
    page,
  }) => {
    await page.goto("/docs/guides/point-your-app");
    const article = page.getByRole("article");
    for (const name of [
      "Copy .env (your app)",
      "Copy lib/paypal-offline.ts",
      "Copy app.py",
      "Copy the curl recipe",
    ]) {
      await expect(article.getByRole("button", { name })).toBeVisible();
    }
    await expect(
      article.getByText("PAYPAL_API_BASE=http://localhost:2999/api/paypal", {
        exact: false,
      }),
    ).not.toHaveCount(0);
  });

  test("MDX pipe tables render as real tables", async ({ page }) => {
    // Every endpoints/reference table across the docs depends on remark-gfm;
    // without it the markdown degrades to paragraphs of pipe characters.
    await page.goto("/docs/emulator");
    await expect(page.locator("article table").first()).toBeVisible();
    // `.first()` because the page now carries two tables that name this
    // operation: the endpoint list and the idempotent-replay table (#283).
    // What is under test is that a pipe table became cells at all, not that
    // any one operation is named once.
    await expect(
      page
        .getByRole("cell", { name: "POST /v2/checkout/orders", exact: true })
        .first(),
    ).toBeVisible();

    await page.goto("/docs/webhooks");
    await expect(
      page.getByRole("cell", { name: "Covered", exact: true }),
    ).toBeVisible();
  });

  // The screenshots are the whole 1440px window shown in a 704px column, so
  // their text is only readable at full size (#1428).
  test("a docs screenshot opens at full size and hands focus back on close", async ({
    page,
  }) => {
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

    // Its own pixels: as wide as the generated image, not the column.
    expect(
      await dialog
        .locator("img")
        .evaluate((img) => img.getBoundingClientRect().width),
    ).toBe(DOCS_SCREENSHOT_SIZE.width);
    const close = page.getByRole("button", {
      name: "Close the full-size screenshot",
    });
    await expect(close).toBeFocused();
    // Tab stays inside: the close button is the dialog's only control.
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();
    // The keyboard reaches the image's far edges: with focus on ✕, the arrow
    // keys scroll the overlay, and ✕ stays in the window while they do.
    const overlay = dialog.locator("xpath=..");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowRight");
    await expect
      .poll(() =>
        overlay.evaluate((el) => ({
          down: el.scrollTop > 0,
          right: el.scrollLeft > 0,
        })),
      )
      .toEqual({ down: true, right: true });
    await expect(close).toBeInViewport();
    await expect(close).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(enlarge).toBeFocused();

    await enlarge.press("Enter");
    await expect(dialog).toBeVisible();
    await close.click();
    await expect(dialog).toBeHidden();
    await expect(enlarge).toBeFocused();
  });

  // A docs heading's id is slugged by the rule check:docs uses to accept a
  // `#anchor` link (lib/heading-slug.mjs), so a link the gate passes lands.
  // Before #677 no heading had an id.
  test("a docs URL with an anchor opens at its heading", async ({ page }) => {
    const heading = page.getByRole("heading", {
      level: 3,
      name: "Patching an order",
    });

    await page.goto("/docs/emulator#patching-an-order");
    await expect(heading).toHaveId("patching-an-order");
    await expect(heading).toBeInViewport();
  });

  // An in-page `#anchor` used to render with target="_blank", so it opened a
  // second tab at the top of the page instead of scrolling this one.
  test("an in-page anchor link scrolls its heading into view in this tab", async ({
    page,
    context,
  }) => {
    const heading = page.getByRole("heading", {
      level: 3,
      name: "Patching an order",
    });

    await page.goto("/docs/emulator");
    await expect(heading).not.toBeInViewport();
    await page
      .getByRole("article")
      .getByRole("link", { name: "patching", exact: true })
      .click();
    await expectSameDocumentURL(page, /\/docs\/emulator#patching-an-order$/);
    await expect(heading).toBeInViewport();
    expect(context.pages()).toHaveLength(1);
  });

  // The link is a `next/link` to another page, so the click is a SOFT
  // navigation whose URL moves only once the router commits /docs/emulator
  // (waitForSoftNavigation, e2e/support/navigation.ts; #816). Once the URL
  // has moved, the commit that moved it has also rendered and scrolled to
  // the heading, so the viewport check below is DOM state again.
  test("a link to a heading on another docs page lands on it", async ({
    page,
  }) => {
    await page.goto("/docs/failure-simulation");
    await page
      .getByRole("article")
      .getByRole("link", { name: "emulator page", exact: true })
      .click();
    await waitForSoftNavigation(page, /\/docs\/emulator#idempotent-replay$/);
    await expect(
      page.getByRole("heading", { level: 3, name: "Idempotent replay" }),
    ).toBeInViewport();
  });

  // check:docs proves each anchor against the Markdown source; this proves it
  // against what /docs actually serves, for every anchor link on every docs
  // route (the same filesystem walk the gate uses, so a page missing from
  // PAGES above is still swept).
  test("every docs anchor link targets an id on its page, and heading ids are unique", async ({
    page,
  }) => {
    const docsRoutes = appPageRoutes().filter(
      (route) => route === "/docs" || route.startsWith("/docs/"),
    );
    const idsByPage = new Map<string, Set<string>>();
    const links: Array<{ from: string; href: string }> = [];
    // A heading id is a slug of its text, so two headings with the same text
    // on one page share an id and an anchor lands on the first. Neither
    // check:docs (a Set of slugs) nor the `has` check below would notice.
    const duplicateIds: Array<{ page: string; id: string }> = [];
    for (const path of docsRoutes) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      const ids = await page
        .locator("[id]")
        .evaluateAll((els) => els.map((el) => el.id));
      idsByPage.set(path, new Set(ids));
      const headingIds = await page
        .locator("article :is(h1, h2, h3, h4, h5, h6)[id]")
        .evaluateAll((els) => els.map((el) => el.id));
      for (const [index, id] of headingIds.entries()) {
        if (headingIds.indexOf(id) !== index) {
          duplicateIds.push({ page: path, id });
        }
      }
      const hrefs = await page
        .locator("article a[href]")
        .evaluateAll((as) => as.map((a) => a.getAttribute("href") ?? ""));
      for (const href of hrefs) {
        if (href.startsWith("#") || /^\/docs[^#]*#/.test(href)) {
          links.push({ from: path, href });
        }
      }
    }

    const broken = links.filter(({ from, href }) => {
      const [target = "", anchor = ""] = href.split("#");
      return !idsByPage.get(target || from)?.has(decodeURIComponent(anchor));
    });
    expect(broken).toEqual([]);
    expect(duplicateIds).toEqual([]);
    // A sweep that finds no anchor links has stopped looking, not started
    // passing.
    expect(links.length).toBeGreaterThan(0);
  });

  test("a docs code block copies the whole snippet", async ({
    page,
    context,
  }) => {
    // Chromium can really grant this, so the assertion is about what landed
    // on the clipboard rather than about a label the chip set optimistically.
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/docs/examples/nextjs-checkout");

    // The second block: the first is the short `npm run demo` (#1030), and
    // this test needs a command wider than its block.
    const block = page.locator("article pre").nth(1);
    await expect(block).toBeVisible();
    await page
      .getByRole("button", { name: "Copy", exact: true })
      .nth(1)
      .click();
    await expect(
      page.getByRole("button", { name: "Copied" }).first(),
    ).toBeVisible();

    const clip = await page.evaluate(() => navigator.clipboard.readText());
    // The command is wider than the block, so this is also the guard that
    // what is copied is the snippet and not the part of it on screen.
    expect(clip).toBe(
      "PAYPAL_EMULATOR_OFFLINE=1 PAYPAL_EMULATOR_FORWARD_URL=http://127.0.0.1:2998/api/webhooks/paypal npm run dev\n",
    );
    // The header row names the fence's language beside the chip; it labels
    // the snippet and is not part of it.
    expect(clip).not.toContain("bash");
    await expect(
      block.locator("xpath=../div").getByText("bash", { exact: true }),
    ).toBeVisible();
  });

  test("the dashboard sidebar links to the docs and back", async ({ page }) => {
    await page.goto("/dashboard");
    await page
      .locator("aside")
      .getByRole("link", { name: "Docs", exact: true })
      .click();
    await waitForSoftNavigation(page, /\/docs$/);

    await page.getByRole("link", { name: "Back to the dashboard" }).click();
    await waitForSoftNavigation(page, /\/dashboard$/);
  });

  test("the feature matrix lists every feature in the shared list", async ({
    page,
  }) => {
    // The matrix is rendered from lib/features.ts, which the landing grid also
    // reads. Asserting against the list (not a copy of it) is what keeps the
    // two surfaces from drifting as features are added.
    await page.goto("/docs/features");
    const article = page.locator("article");

    for (const area of FEATURE_AREAS) {
      await expect(
        article.getByRole("heading", { level: 2, name: area }),
      ).toBeVisible();
    }

    for (const feature of FEATURES) {
      const row = article.getByRole("row").filter({
        has: page.getByRole("cell", { name: feature.title, exact: true }),
      });
      await expect(row).toHaveCount(1);
      await expect(row.getByRole("link")).toHaveAttribute("href", feature.href);
    }
  });

  test("the docs nav reaches the feature matrix", async ({ page }) => {
    await page.goto("/docs");
    await page
      .getByRole("navigation", { name: "Documentation" })
      .getByRole("link", { name: "Every feature" })
      .click();
    await waitForSoftNavigation(page, /\/docs\/features$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Every feature" }),
    ).toBeVisible();
  });

  test("the compatibility matrix renders every operation it claims to", async ({
    page,
  }) => {
    // The page cannot import lib/emulator/compatibility-matrix.ts here (it
    // reaches `server-only` through the vendored OpenAPI slices), and it does
    // not need to: the page states its own row count in prose, computed from
    // the same rows it renders, so the claim and the table are checked
    // against each other. The bijection with the router is the unit guard's
    // job (tests/unit/emulator-compatibility-matrix.test.ts).
    await page.goto("/docs");
    await page
      .getByRole("navigation", { name: "Documentation" })
      .getByRole("link", { name: "Compatibility evidence" })
      .click();
    await waitForSoftNavigation(page, /\/docs\/compatibility$/);

    const article = page.locator("article");
    await expect(
      article.getByRole("heading", { level: 2, name: "Orders v2" }),
    ).toBeVisible();

    const intro = (
      await article.getByRole("paragraph").nth(1).innerText()
    ).replace(/\s+/g, " ");
    const stated = Number(/There are (\d+) rows/.exec(intro)?.[1]);
    // The page's own count, held to the route list both censuses read, so a
    // route added to the router and to no row fails here as well as in the
    // unit guard rather than passing a "more than fifty" floor.
    expect(stated).toBe(HAND_MAINTAINED_ROUTES.length);
    // Every matrix row carries its operation as a row header, which the
    // legend table above it does not, so this counts the matrix rather than
    // every table on the page.
    const operations = article.getByRole("rowheader");
    await expect(operations).toHaveCount(stated);
    const named = await operations.allInnerTexts();
    expect(new Set(named).size, "an operation is listed twice").toBe(stated);

    // The rendering rule, on the rendered page: no cell is blank, and none
    // uses a dash as a value.
    const cells = await article.locator("table td").allInnerTexts();
    expect(cells.length).toBeGreaterThan(stated);
    expect(
      cells.filter((cell) => cell.trim() === "" || cell.trim() === "-"),
    ).toEqual([]);
    expect(cells.filter((cell) => /[\u2014\u2013]/.test(cell))).toEqual([]);

    // The evidence the page exists to show, on the part of the money path
    // the contract steps reached last: the void row names the run that
    // compared it, not a blank. Item 7 of #283; a card authorization reached
    // it in #691.
    const voidRow = article.getByRole("row").filter({
      has: page.getByRole("rowheader", {
        name: "POST /v2/payments/authorizations/{id}/void",
      }),
    });
    await expect(voidRow).toHaveCount(1);
    await expect(voidRow).toContainText("0a663b9 on 2026-10-09");
    await expect(voidRow).toContainText("credentialed Orders v2 runs for #691");
  });

  // The checkout and subscriptions examples are in the nav's Guides group and
  // linked from the index, so neither route into either one depends on the
  // reader knowing the URL.
  test("the Guides group and the index both reach the checkout and subscriptions examples", async ({
    page,
  }) => {
    await page.goto("/docs");
    const nav = page.getByRole("navigation", { name: "Documentation" });
    await nav
      .getByRole("list", { name: "Guides" })
      .getByRole("link", { name: "Next.js checkout" })
      .click();
    await waitForSoftNavigation(page, /\/docs\/examples\/nextjs-checkout$/);
    await expect(
      page.getByRole("cell", { name: "Buyer captures", exact: true }),
    ).toBeVisible();

    await page.goto("/docs");
    await page
      .locator("article")
      .getByRole("link", { name: "Next.js checkout" })
      .click();
    await waitForSoftNavigation(page, /\/docs\/examples\/nextjs-checkout$/);

    await nav
      .getByRole("list", { name: "Guides" })
      .getByRole("link", { name: "Next.js subscriptions" })
      .click();
    await waitForSoftNavigation(
      page,
      /\/docs\/examples\/nextjs-subscriptions$/,
    );
    await expect(
      page.getByRole("cell", { name: "PAYMENT.SALE.COMPLETED", exact: true }),
    ).toBeVisible();

    await page.goto("/docs");
    await page
      .locator("article")
      .getByRole("link", { name: "Next.js subscriptions" })
      .click();
    await waitForSoftNavigation(
      page,
      /\/docs\/examples\/nextjs-subscriptions$/,
    );
  });
});

/**
 * Phone width. The docs shell used to keep its 240px sidebar at every width,
 * which scrolled the whole document sideways (scrollWidth 501 against a 390
 * viewport) and squeezed the article into a ~150px column. Below `md` the
 * sidebar is gone and its links live in a disclosure above the article.
 *
 * The disclosure is addressed by test id throughout: a bare `details` locator
 * would go ambiguous the first time an MDX page uses `<details>` in its own
 * content, which is a reasonable thing for docs to do.
 */
test.describe("Docs on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  const HOOK = "docs-nav-disclosure";

  // /docs/compatibility is the widest page in the docs: six evidence columns
  // and an operation column that must not wrap, so it is the one most likely
  // to push the document sideways rather than scrolling inside its own box.
  for (const path of ["/docs", "/docs/webhooks", "/docs/compatibility"]) {
    test(`${path} does not scroll the document sideways`, async ({ page }) => {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

      // The desktop sidebar must be out of the layout, not merely narrow, and
      // the disclosure above the article has to stand in for it.
      await expect(page.locator("aside")).toBeHidden();
      await expect(page.getByTestId(HOOK)).toBeVisible();

      const { scrollWidth, innerWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(innerWidth);

      // Wide tables and code blocks still scroll inside their own boxes; what
      // matters is that the article gets the viewport instead of a sliver.
      const article = await page.locator("article").boundingBox();
      expect(article?.width).toBeGreaterThan(360);
    });
  }

  test("the nav is reachable through the disclosure", async ({ page }) => {
    await page.goto("/docs");
    const disclosure = page.getByTestId(HOOK);
    const summary = disclosure.locator("summary");

    await expect(summary).toHaveText("Documentation menu");
    await expect(disclosure).not.toHaveAttribute("open", /.*/);

    await summary.click();
    await expect(disclosure).toHaveAttribute("open", /.*/);

    await disclosure.getByRole("link", { name: "Failure simulation" }).click();
    await waitForSoftNavigation(page, /\/docs\/failure-simulation/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Failure simulation" }),
    ).toBeVisible();
    await expect(disclosure.locator('a[aria-current="page"]')).toHaveText(
      "Failure simulation",
    );
    // The panel closes behind the reader rather than covering the new page.
    await expect(disclosure).not.toHaveAttribute("open", /.*/);
  });

  test("the disclosure carries the same four groups as the sidebar", async ({
    page,
  }) => {
    await page.goto("/docs/guides/troubleshooting");
    const disclosure = page.getByTestId(HOOK);
    await disclosure.locator("summary").click();
    await expect(disclosure).toHaveAttribute("open", /.*/);
    const nav = disclosure.getByRole("navigation", { name: "Documentation" });
    await expectGroupedNav(nav);
    await expect(nav.locator('a[aria-current="page"]')).toHaveText(
      "Troubleshooting",
    );
  });

  test("the disclosure is keyboard operable", async ({ page }) => {
    await page.goto("/docs");
    const disclosure = page.getByTestId(HOOK);
    const summary = disclosure.locator("summary");

    await summary.focus();
    await expect(summary).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(disclosure).toHaveAttribute("open", /.*/);

    await page.keyboard.press("Space");
    await expect(disclosure).not.toHaveAttribute("open", /.*/);

    await page.keyboard.press("Space");
    await expect(disclosure).toHaveAttribute("open", /.*/);
  });

  test("the dashboard link survives the collapse", async ({ page }) => {
    await page.goto("/docs");
    await page.getByRole("link", { name: "Dashboard", exact: true }).click();
    await waitForSoftNavigation(page, /\/dashboard$/);
  });
});
