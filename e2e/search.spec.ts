import { existsSync } from "node:fs";
import { MISSING_CLOUDFLARED_BIN } from "./support/cloudflared";
import { type Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { FOCUSABLE_SELECTOR } from "@/lib/focus-trap";

/**
 * The ⌘K command palette (#95): one test per result kind, plus its headline
 * action.
 *
 *   page   — "webhooks" navigates to the feed.
 *   record — a payment from the search index navigates to its detail.
 *   action — "capture completed" fires the simulator and the event lands in
 *            the feed; "tunnel" reports the unavailable relay.
 *
 * Runs on the "forward" project: an offline Studio with the sample dataset
 * that also has a STUDIO_FORWARD_URL, so a fired webhook is actually
 * delivered and recorded in the feed — the only place "it appears in the
 * feed" is provable end to end, the same reason webhook-resend.spec rides
 * this server.
 *
 * That server is also pointed at a cloudflared binary that does not exist
 * (CLOUDFLARED_BIN, see e2e/support/cloudflared.ts), so the tunnel action's
 * refusal is its real behaviour here whether or not this machine ran
 * `npm run tunnel:install` — asserted below, never skipped on (#185).
 *
 * @action startTunnel
 * @action stopTunnel
 * @action sandboxFireMockWebhook
 */

/** Open the palette with ⌘K and wait for its dialog. */
async function openPalette(page: Page) {
  // `data-hydrated` on the header's trigger is the ⌘K chord's own report that
  // its window keydown listener is installed (#135, the same answer #121 gave
  // for the catalog Apply button): press before that and the keystroke is
  // swallowed with no trace, which is how a cold CI runner flaked this spec.
  // It guards the trigger's click path too — same commit, same attribute.
  await expect(page.getByRole("button", { name: /Search/ })).toHaveAttribute(
    "data-hydrated",
    "true",
  );
  await page.keyboard.press("Meta+k");
  const dialog = page.getByRole("dialog", {
    name: "Search pages, actions, and records",
  });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Type a query, wait for the highlighted first result, and press Enter. */
async function runCommand(page: Page, query: string) {
  await page.getByRole("combobox", { name: /Search pages/ }).fill(query);
  // The first option is the one Enter fires — wait for it to render.
  await expect(page.getByRole("option").first()).toBeVisible();
  await page.keyboard.press("Enter");
}

test.describe("Command palette", () => {
  test("a page result navigates", async ({ page }) => {
    await page.goto("/dashboard");
    await openPalette(page);
    await runCommand(page, "webhooks");
    await expect(page).toHaveURL(/\/dashboard\/webhooks$/);
  });

  test("Tab stays inside the open palette instead of reaching the page", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const dialog = await openPalette(page);
    // A query with results, so the trap runs over a rendered result list and
    // not over an empty panel.
    await page.getByRole("combobox", { name: /Search pages/ }).fill("webhooks");
    await expect(page.getByRole("option").first()).toBeVisible();

    // The panel's own cycle, read through the same selector the trap uses —
    // so a control the palette grows later (a result link, a filter select)
    // is covered by this test the day it appears.
    const focusables = dialog.locator(FOCUSABLE_SELECTOR);
    const count = await focusables.count();
    expect(count).toBeGreaterThan(0);
    const first = focusables.first();
    const last = focusables.nth(count - 1);

    // Tab off the last wraps to the first — never to the page behind the
    // backdrop, which is where an unguarded Tab lands.
    await last.focus();
    await page.keyboard.press("Tab");
    await expect(first).toBeFocused();

    // And the other half of the cycle: Shift+Tab off the first reaches the
    // last, still inside the dialog.
    await first.focus();
    await page.keyboard.press("Shift+Tab");
    await expect(last).toBeFocused();
  });

  test("a record result navigates to its detail", async ({ page, request }) => {
    // Take a real record from the same index the palette loads, so the test
    // never hardcodes sample ids that a reseed could change. An order, not a
    // Transaction Search row: a transaction's row key hashes its initiation
    // date (lib/payment-key.ts) and the sample rows date themselves relative
    // to now, so their keys — and the query that would find them — differ
    // between this fetch and the palette's own moments later.
    const index = (await (
      await request.get("/api/studio/search")
    ).json()) as Array<{ type: string; id: string; href: string }>;
    const payment = index.find(
      (r) => r.type === "order" && r.href.startsWith("/dashboard/payments/"),
    );
    expect(payment, "sample data has a payment to open").toBeTruthy();

    await page.goto("/dashboard");
    await openPalette(page);
    // The id is unique, so it selects exactly this record.
    await runCommand(page, payment!.id);
    await expect(page).toHaveURL(new RegExp(`/dashboard/payments/`));
    await expect(page).toHaveURL(new RegExp(encodeURIComponent(payment!.id)));
  });

  test("an action fires a webhook that lands in the feed", async ({ page }) => {
    const EVENT = "PAYMENT.CAPTURE.COMPLETED";
    // Located by table row rather than by role: #102 re-roles these rows from
    // button to row, and which of us lands first must not decide this test.
    const rows = page.locator("tbody tr").filter({ hasText: EVENT });

    await page.goto("/dashboard/webhooks");
    const before = await rows.count();

    await openPalette(page);
    await runCommand(page, "capture completed");

    await expect(
      page
        .getByRole("status", { name: "Action updates" })
        .getByText(`Fired ${EVENT}.`),
    ).toBeVisible({ timeout: 15_000 });

    // The header's SSE refresh re-renders the feed; the new delivery shows.
    await page.goto("/dashboard/webhooks");
    await expect
      .poll(async () => rows.count(), { timeout: 15_000 })
      .toBeGreaterThan(before);
  });

  test.describe("tunnel action", () => {
    test.beforeAll(() => {
      expect(existsSync(MISSING_CLOUDFLARED_BIN)).toBe(false);
    });

    // A refused start leaves its error in the server's tunnel state, which
    // every later spec on this server would render. Clear it through the
    // palette's own Stop verb — the only thing that resets that state.
    test.afterEach(async ({ page }) => {
      await page.goto("/dashboard");
      await openPalette(page);
      await runCommand(page, "stop webhook tunnel");
      await expect(
        page
          .getByRole("status", { name: "Action updates" })
          .getByText("Webhook tunnel stopped."),
      ).toBeVisible({ timeout: 15_000 });
    });

    test("reports the tunnel is unavailable", async ({ page }) => {
      await page.goto("/dashboard");
      await openPalette(page);
      await runCommand(page, "tunnel");
      // Offline with no cloudflared binary, startTunnel refuses and names the
      // opt-in install — a real refusal, not a fake "connecting".
      await expect(
        page
          .getByRole("alert", { name: "Action errors" })
          .getByText(/cloudflared/),
      ).toBeVisible({ timeout: 30_000 });
    });
  });
});
