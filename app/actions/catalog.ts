"use server";

/**
 * Catalog-as-code Server Action — Apply the committed catalog to the current
 * environment from the dashboard. Same engine the CLI uses (lib/catalog/apply),
 * so the button and `npm run catalog:apply` do exactly the same thing.
 *
 * Phase 2 targets offline; applyCatalog throws for other modes and the error
 * is surfaced to the caller.
 */

import { revalidatePath } from "next/cache";
import { applyCatalog } from "@/lib/catalog/apply";
import { saveCatalog } from "@/lib/catalog/save";
import { CatalogError } from "@/lib/catalog/schema";
import type { AppliedChange } from "@/lib/catalog/apply";
import type { CatalogInput } from "@/lib/catalog/schema";

export interface CatalogApplyActionResult {
  success: boolean;
  applied?: AppliedChange[];
  /** True when an immutable change blocked the apply (nothing was written). */
  blocked?: boolean;
  error?: string;
}

export async function applyCatalogAction(): Promise<CatalogApplyActionResult> {
  try {
    const { applied, blocked } = await applyCatalog();
    revalidatePath("/dashboard", "layout");
    return { success: true, applied, blocked };
  } catch (err) {
    const error =
      err instanceof CatalogError
        ? err.message
        : err instanceof Error
          ? err.message
          : "Apply failed";
    return { success: false, error };
  }
}

export interface CatalogSaveActionResult {
  success: boolean;
  error?: string;
}

/**
 * Save edits from the dashboard form back to paypal.catalog.ts. Validates
 * first, so an invalid edit returns an error and never corrupts the file.
 */
export async function saveCatalogAction(
  input: CatalogInput,
): Promise<CatalogSaveActionResult> {
  try {
    await saveCatalog(input);
    revalidatePath("/dashboard", "layout");
    return { success: true };
  } catch (err) {
    const error =
      err instanceof CatalogError
        ? err.message
        : err instanceof Error
          ? err.message
          : "Save failed";
    return { success: false, error };
  }
}
