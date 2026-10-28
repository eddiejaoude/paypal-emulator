/**
 * Write the catalog back to paypal.catalog.ts. PayPal Emulator runs locally, so "Save"
 * in the dashboard means exactly what it says: it rewrites the source file
 * (the one Apply reads and your repo commits). The file stays the source of
 * truth — this just lets you edit it from the UI instead of by hand.
 *
 * The path is overridable via PAYPAL_EMULATOR_CATALOG_FILE (used by the test suite so
 * it never touches the real file): relative to the working directory, or
 * absolute, and a blank value is refused rather than treated as a filename.
 */

import "server-only";

import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { resolvePathOverride } from "@/lib/env-flags";
import {
  normalizeCatalog,
  CatalogError,
  type CatalogInput,
} from "@/lib/catalog/schema";
import { catalogToCode } from "@/lib/catalog/codegen";

/**
 * Absolute path of the catalog file to write.
 *
 * An absolute override is honoured and a blank one refused, in
 * `resolvePathOverride` (lib/env-flags.ts) — the same rule
 * catalog/lockfile.ts applies to PAYPAL_EMULATOR_CATALOG_LOCKFILE, in one place so the
 * pair cannot answer the same question differently. This one is read by
 * `loadCatalogInput` as well as by Save, and that read already resolves the
 * path above its own try block (lib/catalog/load.ts), so a refusal is not
 * mistaken for "no file saved yet" and answered with the compiled catalog.
 * `planCatalog` and `applyCatalog` call that read BEFORE the token exchange
 * for the same reason, which is the ordering their own comments state.
 */
export function catalogFilePath(): string {
  return resolvePathOverride(
    "PAYPAL_EMULATOR_CATALOG_FILE",
    process.env.PAYPAL_EMULATOR_CATALOG_FILE,
    "paypal.catalog.ts",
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
