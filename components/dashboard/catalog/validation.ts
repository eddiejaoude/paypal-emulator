/**
 * What a new key has to satisfy before it becomes a product or a plan. Pure and
 * shared with lib/catalog/ids, so the editor refuses exactly what the codegen
 * would refuse — never a key the generated file cannot express.
 */

import { productIdForKey } from "@/lib/catalog/ids";
import { CatalogError } from "@/lib/catalog/errors";
import type { CatalogInput } from "@/lib/catalog/schema";

/** Why this product key cannot be added, or null when it can. */
export function validateProductKey(
  catalog: CatalogInput,
  key: string,
): string | null {
  if (catalog.products[key]) return `"${key}" already exists.`;
  try {
    productIdForKey(key);
  } catch (err) {
    return err instanceof CatalogError ? err.message : String(err);
  }
  return null;
}

/** Why this plan key cannot be added, or null when it can. */
export function validatePlanKey(
  catalog: CatalogInput,
  key: string,
): string | null {
  return catalog.plans[key] ? `"${key}" already exists.` : null;
}
