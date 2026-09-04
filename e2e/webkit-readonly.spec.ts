import { test, expect } from "./support/coverage-fixture";

/**
 * Studio in WebKit — the `webkit` project (#73 Part 3, §2.8).
 *
 * 40 specs run in Chromium and none in anything else, so a Safari-only
 * failure (a `:has()` that renders differently, an unsupported API in a
 * client component, a `dialog` that never opens) would ship silently. This
 * spec is deliberately READ-ONLY: it proves the pages render and their
 * client-side behaviour works in a second engine, and leaves every mutation
 * to the Chromium projects that own it.
 *
 * The routes are the ones that only read. Connect, Test Lab, Catalog and
 * Settings are excluded on purpose — they carry write forms whose actions
 * belong to the specs that assert what they wrote.
 */

const READ_ONLY_ROUTES: Array<[string, string]> = [
  ["/", "The local developer dashboard for your PayPal integration"],
  ["/docs", "PayPal Studio"],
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
      // Two classes of noise this walk creates itself, not defects:
      //   • "… cannot load … due to access control checks" — WebKit's
      //     wording for a request it CANCELLED, which is every RSC prefetch
      //     the Next router had in flight, and the /api/studio/stream
      //     EventSource the header holds open, when the next goto() happened;
      //   • React #418, the hydration text mismatch this project found on
      //     /dashboard/webhooks and /dashboard/requests. It is a real,
      //     pre-existing bug and it has its own test below rather than a
      //     filter that quietly forgets it.
      if (message.includes("due to access control checks")) return;
      if (message.includes("Minified React error #418")) return;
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
    // KNOWN FAILING, and deliberately recorded rather than filtered: WebKit
    // hydration reports React #418 (server/client text mismatch) on these two
    // routes. The engines disagreeing about ICU's no-break space accounted for
    // /dashboard/payments — normalized in lib/format.ts by this change — but
    // something else still differs on these two, and finding it is a product
    // fix of its own rather than a rider on the test-infrastructure PR that
    // discovered it. test.fail() keeps it in the suite: the day it is fixed,
    // this test goes red and tells whoever fixed it to delete this marker.
    test.fail();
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
    await page.goto("/dashboard/webhooks?event=MOCK-RCV-001");

    const drawer = page.getByRole("dialog", { name: /Webhook event/ });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText("MOCK-RCV-001");

    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
  });

  test("the sidebar navigates client-side", async ({ page }) => {
    await page.goto("/dashboard");

    await page
      .locator("aside")
      .first()
      .getByRole("link", { name: "Webhooks" })
      .click();

    await expect(page).toHaveURL(/\/dashboard\/webhooks/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Webhooks" }).first(),
    ).toBeVisible();
  });
});
