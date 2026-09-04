/**
 * Write the catalog back to paypal.catalog.ts. Studio runs locally, so "Save"
 * in the dashboard means exactly what it says: it rewrites the source file
 * (the one Apply reads and your repo commits). The file stays the source of
 * truth — this just lets you edit it from the UI instead of by hand.
 *
 * The path is overridable via STUDIO_CATALOG_FILE (used by the test suite so it
 * never touches the real file).
 */

import "server-only";

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  normalizeCatalog,
  CatalogError,
  type CatalogInput,
} from "@/lib/catalog/schema";
import { catalogToCode } from "@/lib/catalog/codegen";

/**
 * Absolute path of the catalog file to write.
 *
 * `turbopackIgnore` for the same reason as lib/env-flags.ts's `dataDir()`:
 * the path is read at runtime only, and a `process.cwd()` Turbopack cannot
 * fold makes it trace the whole project into the server bundle.
 */
export function catalogFilePath(): string {
  return join(
    /*turbopackIgnore: true*/ process.cwd(),
    process.env.STUDIO_CATALOG_FILE ?? "paypal.catalog.ts",
  );
}

/**
 * Validate and write the catalog. Throws CatalogError (a fixable message) on
 * invalid input BEFORE touching the file, so a bad edit never corrupts it.
 */
export async function saveCatalog(input: CatalogInput): Promise<void> {
  if (!input || typeof input !== "object" || !input.products || !input.plans) {
    throw new CatalogError(
      "Catalog must have products and plans. Nothing was written.",
    );
  }
  // Full validation — currency codes, prices, product references, id derivation.
  normalizeCatalog(input);

  const path = catalogFilePath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, catalogToCode(input), "utf8");
}
