import { test, expect } from "./support/coverage-fixture";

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
      dialog.getByRole("option", { name: /ORD-8F3K2P/ }),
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

  test("the input is a combobox driving the result listbox", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const dialog = page.getByRole("dialog", { name: /Search/ });
    await expect(async () => {
      await page.keyboard.press("ControlOrMeta+k");
      await expect(dialog).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });

    // Empty query: nothing is popped up, so the combobox says so.
    const input = dialog.getByRole("combobox");
    await expect(input).toHaveAttribute("aria-expanded", "false");

    // "ORD" matches several seeded orders — enough to move the highlight.
    await page.keyboard.type("ORD");
    const listbox = dialog.getByRole("listbox", { name: "Search results" });
    await expect(listbox).toBeVisible();
    await expect(input).toHaveAttribute("aria-expanded", "true");
    const listboxId = await listbox.getAttribute("id");
    expect(listboxId).toBeTruthy();
    await expect(input).toHaveAttribute("aria-controls", listboxId!);

    const options = dialog.getByRole("option");
    expect(await options.count()).toBeGreaterThan(1);
    await expect(options.first()).toHaveAttribute("aria-selected", "true");
    expect(await input.getAttribute("aria-activedescendant")).toBe(
      await options.first().getAttribute("id"),
    );

    // The result count is the only answer a query gets, and it is announced.
    await expect(dialog.locator('[aria-live="polite"]')).toHaveText(
      /^\d+ results?$/,
    );

    // ArrowDown moves the highlight — and says which option it moved to.
    await page.keyboard.press("ArrowDown");
    await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(options.first()).toHaveAttribute("aria-selected", "false");
    expect(await input.getAttribute("aria-activedescendant")).toBe(
      await options.nth(1).getAttribute("id"),
    );
  });
});
