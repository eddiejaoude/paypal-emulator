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

  // The suite's Studio runs with PAYPAL_ENVIRONMENT=offline, which is exactly
  // the value getEnvironment() cannot represent — so this is the case where a
  // resolved-value display would silently print "sandbox" instead.
  test("settings reports the process's PAYPAL_ENVIRONMENT verbatim", async ({
    page,
  }) => {
    await page.goto("/dashboard/settings");

    const envRow = page.locator('[data-credential="PAYPAL_ENVIRONMENT"]');
    await expect(envRow.getByText("offline", { exact: true })).toBeVisible();
    await expect(envRow.getByText("sandbox", { exact: true })).toHaveCount(0);
    // The resolved behaviour belongs in the note, not in the value
    await expect(envRow).toContainText("the built-in emulator at");

    // The shareable snapshot must be paste-accurate, not the routed value.
    // Scoped to the snapshot block: the sidebar's lock tooltip names the
    // variable too.
    const snapshot = page
      .locator("pre")
      .filter({ hasText: "PAYPAL_ENVIRONMENT=" });
    await expect(snapshot).toContainText("PAYPAL_ENVIRONMENT=offline");
    await expect(snapshot).not.toContainText("PAYPAL_ENVIRONMENT=sandbox");

    await expect(
      page.getByText(/Read from the current process environment/),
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

  test("the reset confirm takes focus to the safe choice and announces itself", async ({
    page,
  }) => {
    await page.goto("/dashboard/settings");
    await page.getByRole("button", { name: "Reset all data" }).click();

    // The confirm REPLACES the button that opened it — focus used to fall to
    // <body>, and the warning was never announced at all.
    const cancel = page.getByRole("button", { name: "Cancel" });
    await expect(cancel).toBeFocused();
    await expect(
      page.getByRole("alert").filter({ hasText: /permanently delete/ }),
    ).toBeVisible();

    // Cancel — never actually destroy the seeded state mid-suite
    await cancel.click();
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
