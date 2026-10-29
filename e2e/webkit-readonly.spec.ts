import { test, expect } from "./support/coverage-fixture";
import { unfoldNavGroup } from "./support/nav-groups";
import { waitForSoftNavigation } from "./support/navigation";
import { SAMPLE_EVENTS } from "@/lib/sample-ids";

/**
 * PayPal Emulator in WebKit — the `webkit` project (#73 Part 3, §2.8).
 *
 * 40 specs run in Chromium and none in anything else, so a Safari-only
 * failure (a `:has()` that renders differently, an unsupported API in a
 * client component, a `dialog` that never opens) would ship silently. This
 * spec is deliberately READ-ONLY: it proves the pages render and their
 * client-side behaviour works in a second engine, and leaves every mutation
 * to the Chromium projects that own it.
 *
 * The routes are the ones that only read. Connect, Test Lab, API Explorer,
 * Catalog and Settings are excluded on purpose — they carry write forms whose
 * actions belong to the specs that assert what they wrote.
 */

const READ_ONLY_ROUTES: Array<[string, string]> = [
  ["/", "The local developer dashboard for your PayPal integration"],
  ["/docs", "PayPal Emulator"],
  ["/dashboard", "Overview"],
  ["/dashboard/payments", "Payments"],
  ["/dashboard/subscriptions", "Subscriptions"],
  ["/dashboard/customers", "Customers"],
  ["/dashboard/disputes", "Disputes"],
  ["/dashboard/webhooks", "Webhooks"],
  ["/dashboard/requests", "API Requests"],
  ["/dashboard/health", "Health"],
  ["/dashboard/logs", "Sync History"],
  ["/dashboard/accounts", "Accounts"],
];

test.describe("WebKit", () => {
  test("every read-only route renders its heading, with no script errors", async ({
    page,
  }) => {
    // A client component that throws in WebKit still server-renders, so the
    // heading assertion alone would pass while the page was broken.
    const failures: string[] = [];
    page.on("pageerror", (error) => {
      const message = String(error);
      // The one class of noise this walk creates itself, not a defect:
      // "… cannot load … due to access control checks" is WebKit's wording
      // for a request it CANCELLED, which is every RSC prefetch the Next
      // router had in flight, and the /api/paypal-emulator/stream EventSource the
      // header holds open, when the next goto() happened. React #418 used to
      // be exempted here too; it is fixed (#133), so every route in the walk
      // now has to hydrate cleanly.
      if (message.includes("due to access control checks")) return;
      failures.push(`${page.url()}: ${message}`);
    });

    for (const [route, heading] of READ_ONLY_ROUTES) {
      await page.goto(route);
      await expect(
        page.getByRole("heading", { level: 1, name: heading }).first(),
      ).toBeVisible();
    }

    expect(failures).toEqual([]);
  });

  test("hydrates the table pages without a text mismatch", async ({ page }) => {
    // WebKit reported React #418 (server/client text mismatch) on these two
    // routes when this project was written, and it was recorded here as a
    // known failure rather than filtered away. Both causes are fixed at the
    // formatter in lib/format.ts: the ICU no-break-space normalization
    // (#127) accounted for /dashboard/payments, and these two rows carried
    // the second one — a date+time formatted in a single Intl call, whose
    // CLDR glue macOS WebKit spells " at " and Node spells ", " (#133).
    // lib/format.ts now formats the halves apart and joins them itself, so
    // this is a plain assertion — the only kind that keeps it that way.
    const mismatches: string[] = [];
    page.on("pageerror", (error) => {
      if (String(error).includes("Minified React error #418")) {
        mismatches.push(page.url());
      }
    });

    for (const route of ["/dashboard/webhooks", "/dashboard/requests"]) {
      await page.goto(route);
      await expect(page.getByRole("table").first()).toBeVisible();
    }

    expect(mismatches).toEqual([]);
  });

  test("the timestamp column reads the same in WebKit as on the server", async ({
    page,
  }) => {
    // The specific string that mismatched, asserted directly rather than
    // through the #418 that it caused: WebKit rendered
    // "Sep 4 at 02:05:38 PM" where the server had sent
    // "Sep 4, 02:05:38 PM". Both feeds render fmtTimeWithSeconds in their
    // last data column, so this fails in exactly the engine that diverged,
    // even on a React build whose hydration warning is not minified.
    //
    // The cell is found by its column header, not by its text: a path cell
    // whose random order id ends in "AM" or "PM" (ORD-2UU0PM) matched a
    // text filter first and failed this test on the path (#607).
    for (const [route, column] of [
      ["/dashboard/webhooks", "Timestamp"],
      ["/dashboard/requests", "Time"],
    ] as const) {
      await page.goto(route);

      const header = page.getByRole("columnheader", {
        name: column,
        exact: true,
      });
      const table = page.getByRole("table").filter({ has: header });
      // Every body row has one td per th and no colspan, so the header's
      // cellIndex is the timestamp cell's index in each row.
      const columnIndex = await header.evaluate(
        (th: HTMLTableCellElement) => th.cellIndex,
      );
      const cell = table
        .locator("tbody tr")
        .first()
        .locator("td")
        .nth(columnIndex);

      await expect(cell).toHaveText(
        /^[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}:\d{2} (AM|PM)$/,
      );
    }
  });

  test("the seeded data reaches the tables", async ({ page }) => {
    await page.goto("/dashboard/payments");

    await expect(page.getByRole("table").first()).toBeVisible();
    const rows = page.locator("tbody tr");
    expect(await rows.count()).toBeGreaterThan(0);
    // A money column that renders as "$NaN" in one engine is the kind of
    // thing only a second engine finds.
    await expect(page.locator("tbody tr").first()).toContainText("$");
  });

  test("the webhook payload drawer opens and closes", async ({ page }) => {
    await page.goto(
      `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`,
    );

    const drawer = page.getByRole("dialog", { name: /Webhook event/ });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText(SAMPLE_EVENTS.captureCompleted);

    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
  });

  test("the sidebar unfolds a section and navigates client-side", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const rail = page.locator("aside").first();

    // Webhooks sits in Observe, which starts folded (#1021): the disclosure
    // button is client-side behavior of its own, so it is driven here too.
    await unfoldNavGroup(rail, "Observe");
    await rail.getByRole("link", { name: "Webhooks" }).click();

    await waitForSoftNavigation(page, /\/dashboard\/webhooks/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Webhooks" }).first(),
    ).toBeVisible();
  });

  test("the sandbox switcher opens, arrows and closes", async ({ page }) => {
    // A hand-rolled menu is exactly the kind of control that works in one
    // engine and not another: roving `tabIndex`, a `focus()` from an effect,
    // and Escape on a window listener (#274). Read-only here: nothing is
    // switched and nothing is saved.
    //
    // `End` rather than a count of ArrowDowns: this server's data dir is
    // wiped with no profile seeded, and a credential can only come from a
    // stored profile, so there is nothing above the "+" — and `End` lands on
    // it however many rows there are.
    await page.goto("/dashboard");

    const face = page.locator(
      '[data-testid="sandbox-switcher"] button[aria-haspopup="menu"]',
    );
    const menu = page.getByRole("menu", { name: "Sandbox apps" });
    const add = menu.getByRole("menuitem", { name: "Add sandbox app" });

    await expect(async () => {
      await face.focus();
      await page.keyboard.press("ArrowDown");
      await expect(menu).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
    await page.keyboard.press("End");
    await expect(add).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(face).toBeFocused();
  });
});
