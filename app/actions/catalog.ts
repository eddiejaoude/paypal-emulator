"use server";

/**
 * Catalog-as-code Server Actions — Apply the committed catalog to the current
 * environment from the dashboard, and Save edits back to paypal.catalog.ts.
 * Apply is the same engine the CLI uses (lib/catalog/apply), so the button and
 * `npm run catalog:apply` do exactly the same thing.
 *
 * Apply targets offline and sandbox; applyCatalog throws for live and the
 * error is surfaced to the caller.
 */

import { type ActionResult, refreshDashboard } from "@/app/actions/result";
import { applyCatalog } from "@/lib/catalog/apply";
import { saveCatalog } from "@/lib/catalog/save";
import { catalogErrorMessage } from "@/lib/catalog/present";
import type { AppliedChange } from "@/lib/catalog/apply";
import type { CatalogInput } from "@/lib/catalog/schema";

export type CatalogApplyActionResult = ActionResult<{
  applied?: AppliedChange[];
  /** True when an immutable change blocked the apply (nothing was written). */
  blocked?: boolean;
}>;

export async function applyCatalogAction(): Promise<CatalogApplyActionResult> {
  try {
    const { applied, blocked } = await applyCatalog();
    refreshDashboard();
    return { success: true, applied, blocked };
  } catch (err) {
    return { success: false, error: catalogErrorMessage(err).message };
  }
}

export type CatalogSaveActionResult = ActionResult;

/**
 * Save edits from the dashboard form back to paypal.catalog.ts. Validates
 * first, so an invalid edit returns an error and never corrupts the file.
 */
export async function saveCatalogAction(
  input: CatalogInput,
): Promise<CatalogSaveActionResult> {
  try {
    await saveCatalog(input);
    refreshDashboard();
    return { success: true };
  } catch (err) {
    return { success: false, error: catalogErrorMessage(err).message };
  }
}
