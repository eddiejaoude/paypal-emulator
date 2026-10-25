import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { authed } from "./support/api";
import { E2E_CATALOG_FILE, E2E_DATA_DIRS } from "./support/data-dirs.mjs";

/**
 * The Catalog dashboard page: it browses the committed catalog, shows the
 * generated code, and applies to the offline emulator. The apply flow asserts
 * the RENDERED status changes (not just that a request fired).
 *
 * Self-contained and order-independent: it ensures the catalog is applied, then
 * drives a drift → re-apply cycle entirely through the page, so it doesn't
 * depend on the shared e2e database's starting state.
 *
 * @action applyCatalogAction
 */

const MONTHLY_USD = "P-OFFLINE-PRO_MONTHLY-USD";
/** The throwaway catalog file this server saves to (e2e/support/data-dirs.mjs). */
const CATALOG_FILE = `${E2E_DATA_DIRS.offline}/${E2E_CATALOG_FILE}`;
/** The Apply button's label names the target environment (offline here). */
const APPLY = "Apply to offline emulator";
/** The banner that proves the apply landed — it names the target too. */
const IN_SYNC = "In sync with the offline emulator.";
/** Apply creates/updates in the emulator and re-renders; 5s is tight on CI. */
const APPLY_TIMEOUT = 15_000;

/**
 * Click Apply once React owns the button. It renders enabled straight from the
 * server, so a click dispatched before hydration is swallowed and the status
 * never changes — that is #121, which reproduces every time this page is the
 * first one a browser loads. `data-hydrated` is CatalogApply's own answer to
 * "has React taken this tree over yet": the earliest point the click lands on
 * a live handler.
 */
async function clickApply(page: Page): Promise<void> {
  const applyBtn = page.getByRole("button", { name: APPLY, exact: true });
  await expect(applyBtn).toHaveAttribute("data-hydrated", "true");
  await applyBtn.click();
}

/**
 * Leave the environment in sync whatever the shared e2e database started as,
 * and assert the RENDERED status says so. The page shows either Apply (never
 * applied / drifted) or the In-sync banner, so settle on one of the two before
 * branching: `count()` resolves once and doesn't retry, so it can read an
 * unpainted page and skip the click.
 */
async function ensureApplied(page: Page): Promise<void> {
  const applyBtn = page.getByRole("button", { name: APPLY, exact: true });
  const inSync = page.getByText(IN_SYNC);
  await expect(applyBtn.or(inSync)).toBeVisible();
  if (await applyBtn.isVisible()) await clickApply(page);
  await expect(inSync).toBeVisible({ timeout: APPLY_TIMEOUT });
}

/**
 * The "Plans in your catalog" section: one card per committed plan. The page
 * also lists the emulator's plans under "Currently in offline", seeded ones
 * ("Pro Monthly", "Pro Monthly (14-day trial)") and, once applied, the
 * catalog's own, whose cells can read exactly a plan name. Asserting inside
 * this section means only the catalog cards can satisfy a plan-name match.
 */
function planCards(page: Page): Locator {
  return page.locator("section", {
    has: page.getByRole("heading", {
      name: "Plans in your catalog",
      exact: true,
    }),
  });
}

test.describe("Catalog dashboard", () => {
  test("browses the catalog and shows the generated code", async ({ page }) => {
    await page.goto("/dashboard/catalog");
    await expect(
      page.getByRole("heading", { name: "Catalog", exact: true }),
    ).toBeVisible();
    // Plans from the sample catalog render as catalog cards.
    const plans = planCards(page);
    await expect(plans.getByText("Pro monthly", { exact: true })).toBeVisible();
    await expect(plans.getByText("Pro annual", { exact: true })).toBeVisible();
    // The generated source is shown.
    await expect(page.getByText("defineCatalog({").first()).toBeVisible();
  });

  test("apply reconciles the emulator and the status reads In sync", async ({
    page,
  }) => {
    await page.goto("/dashboard/catalog");
    // Apply if the page offers it, then the status must read In sync.
    await ensureApplied(page);
  });

  test("shows the real environment data (Currently in offline) as first-class", async ({
    page,
  }) => {
    await page.goto("/dashboard/catalog");
    await ensureApplied(page);

    // The section that pulls back what's actually in the emulator.
    await expect(page.getByText(/Currently in offline/)).toBeVisible();
    // The applied plan id and product show up as real data.
    await expect(page.getByText(MONTHLY_USD).first()).toBeVisible();
    await expect(page.getByText("ACME_PRO").first()).toBeVisible();
    // Managed (our catalog) vs unmanaged (seeded) rows are both surfaced.
    await expect(page.getByText("in catalog").first()).toBeVisible();
    await expect(page.getByText("unmanaged").first()).toBeVisible();
  });

  test("editing a price in the form and Save writes the file", async ({
    page,
  }) => {
    await page.goto("/dashboard/catalog");

    // Save is disabled until something changes.
    const saveBtn = page.getByRole("button", { name: /^Save/ });
    await expect(saveBtn).toBeDisabled();

    // Edit the pro-monthly USD price in the form.
    const usdPrice = page.getByLabel("pro-monthly USD price");
    await usdPrice.fill("23");

    // The code panel flips to a diff: the new value is added, the old removed.
    await expect(page.getByText("· unsaved changes")).toBeVisible();
    await expect(page.getByText("23", { exact: true })).toBeVisible(); // added
    await expect(page.getByText("20", { exact: true })).toBeVisible(); // removed

    // Save persists it (to the throwaway PAYPAL_EMULATOR_CATALOG_FILE in e2e). Apply
    // and the page READ that file too, so the edit is now the live catalog.
    await expect(saveBtn).toBeEnabled();
    await saveBtn.click();
    await expect(page.getByText(/Saved to paypal\.catalog\.ts/)).toBeVisible();

    // Restore the committed price and save again, so later tests (and the
    // catalog API spec) diff against the canonical catalog.
    await usdPrice.fill("20");
    await expect(saveBtn).toBeEnabled();
    await saveBtn.click();
    await expect(page.getByText(/Saved to paypal\.catalog\.ts/)).toBeVisible();
  });

  test("a price edit surfaces as drift, and Apply clears it", async ({
    page,
  }) => {
    // Make sure the plan exists first (apply if needed).
    await page.goto("/dashboard/catalog");
    await ensureApplied(page);

    // Simulate a dashboard-style price change straight against the emulator.
    const edit = await page.request.post(
      `/api/mock/v1/billing/plans/${MONTHLY_USD}/update-pricing-schemes`,
      {
        headers: await authed(page.request),
        data: {
          pricing_schemes: [
            {
              billing_cycle_sequence: 2,
              pricing_scheme: {
                fixed_price: { value: "25.00", currency_code: "USD" },
              },
            },
          ],
        },
      },
    );
    expect(edit.status()).toBe(204);

    // The page now reports drift…
    await page.goto("/dashboard/catalog");
    await expect(
      page.getByText(/Drifted from the offline emulator:/),
    ).toBeVisible();
    await expect(
      page.getByText("update price of pro-monthly@USD"),
    ).toBeVisible();

    // …and applying clears it back to In sync.
    await clickApply(page);
    await expect(page.getByText(IN_SYNC)).toBeVisible({
      timeout: APPLY_TIMEOUT,
    });
  });

  test("a rename surfaces as drift, and Apply patches it back", async ({
    page,
  }) => {
    await page.goto("/dashboard/catalog");
    await ensureApplied(page);

    // Rename the plan in the environment — mutable, so this is drift.
    const patch = await page.request.patch(
      `/api/mock/v1/billing/plans/${MONTHLY_USD}`,
      {
        headers: await authed(page.request),
        data: [{ op: "replace", path: "/name", value: "Renamed elsewhere" }],
      },
    );
    expect(patch.status()).toBe(204);

    await page.goto("/dashboard/catalog");
    await expect(
      page.getByText("update name of pro-monthly@USD"),
    ).toBeVisible();
    // The live table shows what the environment actually holds.
    const renamedRow = page.getByRole("cell", { name: /Renamed elsewhere/ });
    await expect(renamedRow).toBeVisible();

    await clickApply(page);
    await expect(page.getByText(IN_SYNC)).toBeVisible({
      timeout: APPLY_TIMEOUT,
    });
    await expect(renamedRow).toHaveCount(0);
  });

  test("says so when paypal.catalog.ts can't be evaluated", async ({
    page,
  }) => {
    // The page must never serve the build-time catalog silently: everything on
    // it — the diff, Apply, the editor's starting point — would then describe
    // a file the developer isn't looking at.
    const had = existsSync(CATALOG_FILE);
    const original = had ? readFileSync(CATALOG_FILE, "utf8") : null;
    writeFileSync(
      CATALOG_FILE,
      `import { defineCatalog } from "@/lib/catalog/schema";
export default defineCatalog({ products: {}, plans: {} }) satisfies unknown;
`,
    );
    try {
      await page.goto("/dashboard/catalog");
      await expect(
        page.getByText(
          /Showing the compiled catalog\. paypal\.catalog\.ts could not be evaluated:/,
        ),
      ).toBeVisible();
      // The committed catalog is what's shown, and it still works. Scoped to
      // the catalog cards, so no emulator row can stand in for it.
      await expect(
        planCards(page).getByText("Pro monthly", { exact: true }),
      ).toBeVisible();
    } finally {
      if (original === null) rmSync(CATALOG_FILE, { force: true });
      else writeFileSync(CATALOG_FILE, original);
    }

    // Restored: the notice is gone.
    await page.goto("/dashboard/catalog");
    await expect(page.getByText(/Showing the compiled catalog/)).toHaveCount(0);
  });
});
