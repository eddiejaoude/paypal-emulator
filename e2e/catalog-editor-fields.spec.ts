import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test, expect } from "./support/coverage-fixture";
import { E2E_CATALOG_FILE, E2E_DATA_DIRS } from "./support/data-dirs.mjs";

/**
 * Every field of the catalog editor, round-tripped into the file (#73 §2.7.3).
 * One field — the pro-monthly USD price — was covered; the other thirteen
 * rewrite the committed paypal.catalog.ts untested, and a form control wired
 * to the wrong key silently writes the wrong catalog.
 *
 * The assertion is the FILE, not the code preview: the preview and the save
 * both come from catalogToCode, so asserting the preview would only prove
 * codegen agrees with itself. Save writes to the throwaway
 * STUDIO_CATALOG_FILE (playwright.config.ts), and the file is restored
 * afterwards because the catalog specs that follow diff against the canonical
 * catalog.
 *
 * @action saveCatalogAction
 */

/** The throwaway catalog file this server saves to (e2e/support/data-dirs.mjs). */
const CATALOG_FILE = `${E2E_DATA_DIRS.offline}/${E2E_CATALOG_FILE}`;

test.describe("Catalog editor fields", () => {
  let original: string | null = null;

  test.beforeEach(() => {
    original = existsSync(CATALOG_FILE)
      ? readFileSync(CATALOG_FILE, "utf8")
      : null;
  });

  test.afterEach(() => {
    if (original === null) rmSync(CATALOG_FILE, { force: true });
    else writeFileSync(CATALOG_FILE, original);
  });

  test("every product and plan field is written to the catalog file", async ({
    page,
  }) => {
    await page.goto("/dashboard/catalog");
    const save = page.getByRole("button", { name: /^Save/ });
    await expect(save).toBeDisabled();

    // ── Product: name, description, type, category ────────────────────────
    await page.getByLabel("studio-pro product name").fill("Studio Pro Edited");
    await page
      .getByLabel("studio-pro product description")
      .fill("Edited by the field round-trip spec.");
    await page.getByLabel("studio-pro product type").selectOption("DIGITAL");
    // Lower-cased on purpose: the field upper-cases as you type, and the file
    // must carry what PayPal accepts, not what was typed.
    await page.getByLabel("studio-pro product category").fill("digital_media");

    // ── Plan: name, description, interval unit + count ────────────────────
    await page.getByLabel("pro-monthly name").fill("Pro — Edited");
    await page
      .getByLabel("pro-monthly description")
      .fill("Monthly, with an edited description.");
    await page.getByLabel("pro-monthly interval unit").selectOption("WEEK");
    await page.getByLabel("pro-monthly interval count").fill("2");

    // ── Prices: edit one, drop one, add one ───────────────────────────────
    await page.getByLabel("pro-monthly USD price").fill("23.50");
    // Plans render in catalog order (pro-monthly, then pro-annual) and each
    // renders its own currency controls, so the first is pro-monthly's.
    await page.getByRole("button", { name: "Remove EUR" }).first().click();
    await page.getByLabel("Currency to add").last().selectOption("GBP");
    await page.getByRole("button", { name: "Add", exact: true }).last().click();

    // ── Trial: off on one plan, on (with days + price) on the other ───────
    await page.getByRole("checkbox", { name: "pro-monthly trial" }).uncheck();
    await page.getByRole("checkbox", { name: "pro-annual trial" }).check();
    await page
      .getByRole("spinbutton", { name: "pro-annual trial days" })
      .fill("21");
    await page
      .getByRole("spinbutton", { name: "pro-annual trial price" })
      .fill("5.50");

    await expect(page.getByText("· unsaved changes")).toBeVisible();
    await expect(save).toBeEnabled();
    await save.click();
    await expect(page.getByText(/Saved to paypal\.catalog\.ts/)).toBeVisible();

    const written = readFileSync(CATALOG_FILE, "utf8");
    // Product
    expect(written).toContain('name: "Studio Pro Edited"');
    expect(written).toContain(
      'description: "Edited by the field round-trip spec."',
    );
    expect(written).toContain('type: "DIGITAL"');
    expect(written).toContain('category: "DIGITAL_MEDIA"');
    // Plan
    expect(written).toContain('name: "Pro — Edited"');
    expect(written).toContain(
      'description: "Monthly, with an edited description."',
    );
    expect(written).toContain('interval: { unit: "WEEK", count: 2 }');
    // Prices: USD edited, EUR gone from pro-monthly, GBP added to pro-annual
    expect(written).toContain("prices: { USD: 23.5 }");
    expect(written).toContain("prices: { USD: 200, EUR: 190, GBP: 10 }");
    // Trials: removed from pro-monthly, added to pro-annual
    expect(written).toContain("trial: { days: 21, price: 5.5 }");
    expect(written.match(/trial: \{/g)).toHaveLength(1);

    // The page now reads the file it just wrote — the editor's starting point
    // is the saved catalog, not the build-time one.
    await page.goto("/dashboard/catalog");
    await expect(page.getByLabel("studio-pro product name")).toHaveValue(
      "Studio Pro Edited",
    );
    await expect(page.getByLabel("pro-monthly USD price")).toHaveValue("23.5");
  });

  test("Remove plan and Remove product write the removal, in that order", async ({
    page,
  }) => {
    await page.goto("/dashboard/catalog");

    // A product with plans pointing at it cannot be removed — the button says
    // why rather than silently writing a dangling reference.
    const removeProduct = page.getByRole("button", {
      name: "Remove product studio-pro",
    });
    await expect(removeProduct).toBeDisabled();
    await expect(removeProduct).toHaveAttribute(
      "title",
      /2 plans reference this product/,
    );

    await page.getByRole("button", { name: "Remove plan pro-annual" }).click();
    await expect(removeProduct).toHaveAttribute(
      "title",
      /1 plan reference this product/,
    );
    await page.getByRole("button", { name: "Remove plan pro-monthly" }).click();

    // With nothing referencing it, the product can go too.
    await expect(removeProduct).toBeEnabled();
    await removeProduct.click();

    await page.getByRole("button", { name: /^Save/ }).click();
    await expect(page.getByText(/Saved to paypal\.catalog\.ts/)).toBeVisible();

    const written = readFileSync(CATALOG_FILE, "utf8");
    expect(written).not.toContain("studio-pro");
    expect(written).not.toContain("pro-monthly");
    expect(written).not.toContain("pro-annual");
    // Still a valid catalog module, just an empty one.
    expect(written).toContain("export default defineCatalog({");
  });
});
