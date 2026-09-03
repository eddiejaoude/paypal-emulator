/**
 * Public entry point for catalog-as-code.
 *
 * App code resolves ids from here:
 *   import { planId, productId } from "@/lib/catalog";
 *
 * The catalog file itself imports defineCatalog (also re-exported here). The
 * resolver is server-side (it reads the current mode), so import it from
 * Server Components / Actions.
 *
 * The presentation helpers are here too: every surface that reports a diff or
 * a catalog failure — the control route, the Server Actions, the MCP tool, the
 * dashboard view — goes through the same two functions.
 */

export { planId, productId } from "@/lib/catalog/resolve";
export { defineCatalog, type CatalogInput } from "@/lib/catalog/schema";
export { CatalogError, CatalogEnvError } from "@/lib/catalog/errors";
export {
  summarizeDiff,
  catalogErrorMessage,
  type CatalogDiffSummary,
  type CatalogErrorMessage,
} from "@/lib/catalog/present";
