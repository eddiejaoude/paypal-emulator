"use server";

/**
 * Catalog-as-code Server Actions — Apply the committed catalog to the current
 * environment from the dashboard, and Save edits back to paypal.catalog.ts.
 * Apply is the same engine the CLI uses (lib/catalog/apply), so the button and
 * `npm run catalog:apply` do exactly the same thing.
 *
 * Both go through `assertLocalRequest`: Apply creates products and plans in
 * the target environment and Save rewrites a file in the developer's repo, so
 * a tunnelled or cross-origin caller is refused here rather than left to
 * proxy.ts alone (#525).
 */

import {
  type ActionResult,
  assertLocalRequest,
  refreshDashboard,
  refuseInSnapshot,
} from "@/app/actions/result";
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
  await assertLocalRequest("catalog apply");
  const frozen = refuseInSnapshot("Applying the catalog");
  if (frozen) return frozen;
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
  await assertLocalRequest("catalog save");
  try {
    await saveCatalog(input);
    refreshDashboard();
    return { success: true };
  } catch (err) {
    return { success: false, error: catalogErrorMessage(err).message };
  }
}
