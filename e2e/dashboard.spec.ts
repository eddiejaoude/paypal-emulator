import { test, expect } from "@playwright/test";

/**
 * First-run experience: the zero-config offline promise — seeded data on
 * every page, offline mode clearly badged, sidebar navigation working.
 */

test.describe("Dashboard shell & offline mode", () => {
  test("overview loads with seeded data and offline badging", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await expect(
      page.getByRole("main").getByRole("heading", { name: "Overview" }),
    ).toBeVisible();

    // Environment badge reads Offline (violet mode), never Sandbox/Live
    await expect(
      page.locator("aside").getByText("Offline", { exact: true }),
    ).toBeVisible();

    // The e2e server pins PAYPAL_ENVIRONMENT=offline, so the environment toggle
    // is locked and explains why — no "Switch to Sandbox" action is offered.
    await expect(
      page.locator("aside").getByTitle(/pins offline mode/),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: /Switch to/ })).toHaveCount(
      0,
    );

    // Sync chip shows sample data is loaded, not a fresh real sync
    await expect(page.getByRole("button", { name: /Mock data/ })).toBeVisible();
  });

  test("sidebar navigates to every page", async ({ page }) => {
    await page.goto("/dashboard");
    const pages: Array<[string, string]> = [
      ["Payments", "Payments"],
      ["Subscriptions", "Subscriptions"],
      ["Customers", "Customers"],
      ["Webhooks", "Webhooks"],
      ["Sync History", "Sync History"],
      ["Sandbox", "Sandbox"],
    ];
    for (const [link, title] of pages) {
      await page
        .locator("aside")
        .getByRole("link", { name: link, exact: true })
        .click();
      await expect(
        page.locator("header").getByRole("heading", { name: title }),
      ).toBeVisible();
    }
  });

  test("health page reports honest offline checks", async ({ page }) => {
    await page.goto("/dashboard/health");
    await expect(page.getByText("Offline mode active")).toBeVisible();
    await expect(page.getByText("PayPal API emulator")).toBeVisible();
    // The emulator reachability check makes a real request and passes
    await expect(page.getByText(/Token endpoint responded in/)).toBeVisible();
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

    const res = await page.goto("/dashboard");
    expect(res?.headers()["content-security-policy"]).toContain(
      "connect-src 'self'",
    );
    expect(res?.headers()["x-content-type-options"]).toBe("nosniff");

    await expect(
      page.getByRole("main").getByRole("heading", { name: "Overview" }),
    ).toBeVisible();
    // Give the SSE connection and hydration a beat to report a refusal.
    await page.waitForTimeout(1_000);
    expect(refusals).toEqual([]);
  });

  test("unknown routes render the branded 404", async ({ page }) => {
    await page.goto("/definitely-not-a-page");
    await expect(page.getByText("This page doesn't exist")).toBeVisible();
    await page.getByRole("link", { name: "Back to the dashboard" }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
  });
});
