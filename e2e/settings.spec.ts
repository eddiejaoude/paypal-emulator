import { test, expect } from "@playwright/test";

test.describe("Settings & subscriptions pages", () => {
  test("settings frames missing credentials as offline mode, not an error", async ({
    page,
  }) => {
    await page.goto("/dashboard/settings");
    await expect(
      page.getByText("Offline mode — no credentials needed"),
    ).toBeVisible();
    // Neutral chips, not red "Missing" warnings, for the supported state
    await expect(page.getByText("Not set").first()).toBeVisible();
    await expect(page.getByText("Missing", { exact: true })).not.toBeVisible();
    // Mode card shows offline (violet), never a green "live"
    await expect(
      page.getByText("offline", { exact: true }).first(),
    ).toBeVisible();
  });

  test("subscriptions page lists seeded plans and subscribers", async ({
    page,
  }) => {
    await page.goto("/dashboard/subscriptions");
    await expect(page.getByText("Pro Monthly").first()).toBeVisible();
    await expect(page.getByText("sarah.chen@email.com").first()).toBeVisible();
  });

  test("reset all data requires explicit confirmation", async ({ page }) => {
    await page.goto("/dashboard/settings");
    await page.getByRole("button", { name: "Reset all data" }).click();
    await expect(page.getByText(/This will permanently delete/)).toBeVisible();
    // Cancel — never actually destroy the seeded state mid-suite
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(
      page.getByText(/This will permanently delete/),
    ).not.toBeVisible();
  });

  test("copy buttons report the real clipboard result", async ({
    page,
    context,
  }) => {
    // Chromium can actually grant this, so the assertion below is about the
    // clipboard's contents — not about a label the button set optimistically.
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/dashboard/settings");

    await page.getByRole("button", { name: "Copy cURL" }).click();

    await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip).toContain("curl -X POST");
    expect(clip).toContain("/v1/oauth2/token");
    expect(clip).toContain("grant_type=client_credentials");
  });
});
