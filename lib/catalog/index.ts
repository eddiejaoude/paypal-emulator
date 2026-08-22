/**
 * Public entry point for catalog-as-code.
 *
 * App code resolves ids from here:
 *   import { planId, productId } from "@/lib/catalog";
 *
 * The catalog file itself imports defineCatalog (also re-exported here). The
 * resolver is server-side (it reads the current mode), so import it from
 * Server Components / Actions.
 */

export { planId, productId } from "@/lib/catalog/resolve";
export { defineCatalog, type CatalogInput } from "@/lib/catalog/schema";
