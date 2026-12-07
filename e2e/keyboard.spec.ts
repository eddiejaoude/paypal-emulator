import type { Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { paintedContrast } from "./support/contrast";
import {
  waitForDashboardSkeleton,
  waitForShellHydrated,
  waitForSoftNavigation,
} from "./support/navigation";

/**
 * The keyboard layer (#102): go-to chords, the `?` cheat sheet, `/` to the
 * page search, and the `j`/`k` row cursor. The decision logic is unit-tested
 * in tests/unit/use-key-sequence.test.ts; this proves the wiring end to end —
 * the listener is mounted, a real page's rows carry the cursor, and the ignore
 * rules hold against an actual focused input.
 */

/** The event-feed rows on the Webhooks page. */
const feedRows = (page: Page) =>
  page
    .locator("section", {
      has: page.getByRole("heading", { name: "Event Feed" }),
    })
    .locator("tbody tr");

test.describe("Go-to shortcuts", () => {
  test("g w lands on Webhooks from another page", async ({ page }) => {
    await page.goto("/dashboard/payments");
    // Retry the chord until React has hydrated — a keypress before then is
    // swallowed, exactly like the ⌘K spec.
    await expect(async () => {
      await page.keyboard.press("g");
      await page.keyboard.press("w");
      await page.waitForURL(/\/dashboard\/webhooks/, { timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    // Outside the loop: a slow render is not a swallowed chord (#930).
    await waitForDashboardSkeleton(page);
    // Webhooks sits in Observe, which was folded: arriving opens it, so the
    // row the rail marks active is on screen (#1021).
    await expect(
      page.locator("aside").getByRole("button", { name: /^Observe/ }),
    ).toHaveAttribute("aria-expanded", "true");
  });

  test("the sidebar advertises each page's letter in its title", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await expect(
      page.getByRole("link", { name: "Test Lab" }).first(),
    ).toHaveAttribute("title", /press g then s/);
  });
});

test.describe("Folded rail sections", () => {
  test("open and fold from the keyboard, and a folded section takes no tab stops", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await waitForShellHydrated(page);
    const rail = page.locator("aside");
    const resources = rail.getByRole("button", { name: /^Resources/ });
    const observe = rail.getByRole("button", { name: /^Observe/ });

    // Folded, Resources' six rows are skipped: Tab goes straight from its
    // heading to the next one.
    await resources.focus();
    await page.keyboard.press("Tab");
    await expect(observe).toBeFocused();

    // Enter opens it and the next stop is its first row; Space folds it.
    await page.keyboard.press("Shift+Tab");
    await expect(resources).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(resources).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Tab");
    await expect(rail.getByRole("link", { name: "Payments" })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Space");
    await expect(resources).toHaveAttribute("aria-expanded", "false");
    await expect(resources).toBeFocused();
  });
});

test.describe("Help overlay", () => {
  test("? opens a labelled dialog that Escape closes", async ({ page }) => {
    await page.goto("/dashboard");
    const dialog = page.getByRole("dialog", { name: /Keyboard shortcuts/ });

    await expect(async () => {
      await page.keyboard.press("?");
      await expect(dialog).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });

    // It lists a real binding, drawn from the same table the handlers use.
    await expect(dialog.getByText("Show this help")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
  });
});

test.describe("Row cursor", () => {
  test("j j Enter opens the third event's drawer; Escape returns focus to it", async ({
    page,
  }) => {
    await page.goto("/dashboard/webhooks");

    const rows = feedRows(page);
    await expect(rows.first()).toBeVisible();
    await expect(page.locator('tbody tr[tabindex="0"]')).toHaveCount(1);
    expect(await rows.count()).toBeGreaterThanOrEqual(3);

    const thirdLabel = await rows.nth(2).getAttribute("aria-label");
    expect(thirdLabel).toBeTruthy();

    // Cursor starts on row 1; two js reach row 3, Enter opens it. The feed is
    // server-rendered with its tabindex in place, so the tab order above says
    // nothing about the cursor's window listener, which hydration installs.
    // The first j is retried until React has hydrated: a keypress before then
    // is swallowed, and both were on a hosted runner's first attempt (#1471).
    // A handled j moves focus inside its own keydown, so a retry cannot
    // overshoot to row 3.
    await expect(async () => {
      await page.keyboard.press("j");
      await expect(rows.nth(1)).toBeFocused({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await page.keyboard.press("j");
    await expect(rows.nth(2)).toBeFocused();

    await page.keyboard.press("Enter");
    const drawer = page.getByRole("dialog", { name: /Webhook event/ });
    await expect(drawer).toBeVisible();

    // The drawer restores focus to the row that opened it.
    await page.keyboard.press("Escape");
    await expect(drawer).not.toBeVisible();
    await expect(rows.nth(2)).toBeFocused();
    await expect(rows.nth(2)).toHaveAttribute("aria-label", thirdLabel!);
  });
});

/**
 * The cursor on a SERVER-rendered table. The test above walks the Webhooks
 * event feed, which is a client component using `RovingRow` directly; the
 * three tables built from `ClickableTr` (customers, invoices, payouts)
 * reach the same hook through a wrapper, because a server component cannot
 * pass `onOpen` across the boundary.
 *
 * #188 rebuilt that wrapper on top of `RovingRow` instead of repeating its
 * `<tr>`, and neither typecheck nor a screenshot can see whether the row
 * still joins the roving tabindex or still opens on Enter. This is what says
 * so: exactly one row in the tab order, `j` moves it, `Enter` navigates.
 */
test.describe("Row cursor on a server-rendered table", () => {
  test("j j Enter opens the third customer", async ({ page }) => {
    await page.goto("/dashboard/customers");

    const rows = page.locator("tbody tr[aria-label^='Open customer']");
    await expect(rows.first()).toBeVisible();
    expect(await rows.count()).toBeGreaterThanOrEqual(3);

    // Roving tabindex: one stop for the whole table, not one per row.
    await expect(page.locator("tbody tr[tabindex='0']")).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute("tabindex", "0");

    // The cursor starts on row 1, so two js reach row 3. Retried until React
    // has hydrated — a keypress before then is swallowed.
    await expect(async () => {
      await page.keyboard.press("j");
      await expect(rows.nth(1)).toBeFocused({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await page.keyboard.press("j");
    await expect(rows.nth(2)).toBeFocused();
    await expect(rows.nth(2)).toHaveAttribute("tabindex", "0");
    await expect(rows.first()).toHaveAttribute("tabindex", "-1");

    // …and Enter opens what the row points at — the wrapper's whole job.
    const label = await rows.nth(2).getAttribute("aria-label");
    const email = label!.replace("Open customer ", "");
    await page.keyboard.press("Enter");
    await waitForSoftNavigation(
      page,
      `/dashboard/customers/${encodeURIComponent(email)}`,
    );
  });

  // #1218: the two lists the cheat sheet advertised j/k for and did not
  // carry. Subscriptions rows open the subscription's page; Disputes rows
  // open the disputed payment until a dispute has a page of its own.
  for (const { path, label, opens } of [
    {
      path: "/dashboard/subscriptions",
      label: "Open subscription ",
      opens: /\/dashboard\/subscriptions\/I-[^/?#]+$/,
    },
    {
      path: "/dashboard/disputes",
      label: "Open the payment disputed in ",
      opens: /\/dashboard\/payments\/[^/?#]+$/,
    },
  ]) {
    test(`j, k and Enter walk and open the ${path} rows`, async ({ page }) => {
      await page.goto(path);
      const rows = page.locator(`tbody tr[aria-label^='${label}']`);
      await expect(rows.first()).toBeVisible();
      expect(await rows.count()).toBeGreaterThanOrEqual(2);
      await expect(page.locator("tbody tr[tabindex='0']")).toHaveCount(1);

      await expect(async () => {
        await page.keyboard.press("j");
        await expect(rows.nth(1)).toBeFocused({ timeout: 1_000 });
      }).toPass({ timeout: 10_000 });
      await page.keyboard.press("k");
      await expect(rows.first()).toBeFocused();
      await page.keyboard.press("j");
      await expect(rows.nth(1)).toBeFocused();
      await page.keyboard.press("Enter");
      await waitForSoftNavigation(page, opens);
    });
  }
});

test.describe("The ignore rules", () => {
  test("a go-to chord does not fire while typing in a field", async ({
    page,
  }) => {
    await page.goto("/dashboard/payments");

    const search = page.getByLabel("Search");
    await search.click();
    await expect(search).toBeFocused();

    // g then w while the filter has focus must type, not navigate.
    await page.keyboard.type("gw");
    await expect(search).toHaveValue("gw");
    await expect(page).toHaveURL(/\/dashboard\/payments/);
  });

  test("/ focuses the page's search box", async ({ page }) => {
    await page.goto("/dashboard/payments");
    const search = page.getByLabel("Search");
    await expect(search).toBeVisible();

    await expect(async () => {
      // Somewhere neutral first, so `/` is not already in the box.
      await page.locator("body").click({ position: { x: 5, y: 5 } });
      await page.keyboard.press("/");
      await expect(search).toBeFocused({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });

    // The slash itself was consumed, not typed into the box.
    await expect(search).toHaveValue("");
  });
});

/**
 * Move focus into <main> the way a keyboard user does: from the tab stop just
 * before it in document order, one Tab. Not the skip link, which focuses
 * <main> from script, and not 37 presses from the top of the page, which
 * would make the test about how many controls the header has today.
 */
async function tabIntoMain(page: Page): Promise<void> {
  const main = page.locator("#main");
  await expect(async () => {
    await main.evaluate((region) => {
      const before = [
        ...document.querySelectorAll<HTMLElement>(
          "a[href], button, input, select, textarea, summary, [tabindex]",
        ),
      ].filter(
        (el) =>
          el.tabIndex >= 0 &&
          !el.matches(":disabled") &&
          el.checkVisibility() &&
          !el.contains(region) &&
          (region.compareDocumentPosition(el) &
            Node.DOCUMENT_POSITION_PRECEDING) !==
            0,
      );
      const last = before.at(-1);
      if (!last) throw new Error("no tab stop before <main>");
      last.focus();
    });
    await page.keyboard.press("Tab");
    await expect(main).toBeFocused({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
}

test.describe("The main content region (#1093)", () => {
  // <main> is a tab stop on purpose: it is the page's only scroll container,
  // and keyboard scrolling must not depend on a page's data having put a
  // focusable child inside it (app/dashboard/layout.tsx has the long form).
  // A tab stop has to be SEEN, so a press that lands there paints a ring.
  // One route: the ring and its backdrop live in the layout, not the page.
  test("Tab into main paints a ring at 3:1 or better", async ({ page }) => {
    await page.goto("/dashboard/logs");
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    const main = page.locator("#main");

    await tabIntoMain(page);

    expect(await main.evaluate((el) => el.matches(":focus-visible"))).toBe(
      true,
    );
    await expect(main).not.toHaveCSS("outline-style", "none");
    // WCAG 1.4.11: a focus indicator is a UI component's state, 3:1
    // against what it is drawn on. The offset is negative, so that is
    // main's own backdrop.
    expect(await paintedContrast(main, "outlineColor")).toBeGreaterThan(3);
  });

  test("a pointer click into main paints no ring", async ({ page }) => {
    await page.goto("/dashboard/logs");
    const heading = page.getByRole("heading", { level: 1 }).first();
    await expect(heading).toBeVisible();
    const main = page.locator("#main");

    // The heading is not focusable, so the click focuses its nearest
    // focusable ancestor: <main>, without :focus-visible.
    await heading.click();
    await expect(main).toBeFocused();
    await expect(main).toHaveCSS("outline-style", "none");
  });
});
