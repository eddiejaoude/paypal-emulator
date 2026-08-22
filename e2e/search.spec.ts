import { test, expect } from "@playwright/test";

test.describe("Cmd+K search", () => {
  test("opens as a dialog, finds seeded data, and navigates on Enter", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const dialog = page.getByRole("dialog", { name: /Search/ });
    // Retry the shortcut: a keypress before React hydrates is swallowed.
    await expect(async () => {
      await page.keyboard.press("ControlOrMeta+k");
      await expect(dialog).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });

    await page.keyboard.type("ORD-8F3K2P");
    await expect(
      dialog.getByRole("button", { name: /ORD-8F3K2P/ }),
    ).toBeVisible();

    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/dashboard\/payments\/ORD-8F3K2P/);
  });

  test("Escape closes the overlay", async ({ page }) => {
    await page.goto("/dashboard");
    const dialog = page.getByRole("dialog", { name: /Search/ });
    await expect(async () => {
      await page.keyboard.press("ControlOrMeta+k");
      await expect(dialog).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
  });
});
