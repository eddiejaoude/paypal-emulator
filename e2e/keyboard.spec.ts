import type { Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";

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
      await expect(page).toHaveURL(/\/dashboard\/webhooks/, { timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
  });

  test("the sidebar advertises each page's letter in its title", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await expect(
      page.getByRole("link", { name: "Webhooks" }).first(),
    ).toHaveAttribute("title", /press g then w/);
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

    // The cursor is live once the first row is in the tab order.
    const rows = feedRows(page);
    await expect(rows.first()).toBeVisible();
    await expect(page.locator('tbody tr[tabindex="0"]')).toHaveCount(1);
    expect(await rows.count()).toBeGreaterThanOrEqual(3);

    const thirdLabel = await rows.nth(2).getAttribute("aria-label");
    expect(thirdLabel).toBeTruthy();

    // Cursor starts on row 1; two js reach row 3, Enter opens it.
    await page.keyboard.press("j");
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
 * four tables built from `ClickableTr` (activity, customers, invoices,
 * payouts) reach the same hook through a wrapper, because a server component
 * cannot pass `onOpen` across the boundary.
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
    await expect(page).toHaveURL(
      `/dashboard/customers/${encodeURIComponent(email)}`,
    );
  });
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
