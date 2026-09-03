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

  test("the webhook headline says what it measures, and admits when it can't", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const acceptance = page.locator("a", { hasText: "Handler Acceptance" });

    // Offline with no forward target: seeded samples are the only deliveries
    // on file and they are fixtures, so there is nothing to measure. It says
    // so, instead of averaging the fixtures into a percentage (the old card
    // read "Webhook Success 75% · Last 30 days" here).
    await expect(acceptance).toContainText("No real deliveries yet");
    await expect(acceptance).not.toContainText("%");
    await expect(acceptance).not.toContainText("Last 30 days");
    await expect(page.getByText("Webhook Success")).toHaveCount(0);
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
