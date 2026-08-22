/**
 * Load the catalog the developer has ON DISK, not the copy the bundler
 * compiled at build time.
 *
 * Why this exists: apply and the dashboard used to `import` paypal.catalog.ts
 * statically, which is stale in two situations —
 *   • under `next start`, a dashboard Save rewrites the file but the running
 *     server keeps the build-time copy, so Apply pushed old data;
 *   • STUDIO_CATALOG_FILE (used by the test suites) redirects where Save
 *     WRITES, and the static import never read from there.
 *
 * The file is evaluated with `new Function` after stripping its import lines
 * and default export. That is safe here for the same reason `import`ing it is:
 * it is the developer's own repo code, already executed by the bundler at
 * build time — this just executes the CURRENT version of it. Content saved
 * from the dashboard is validated and string-escaped by codegen before it is
 * ever written.
 *
 * If the file can't be read or evaluated (e.g. hand-written TypeScript-only
 * syntax that plain JS evaluation rejects), we fall back to the compiled
 * import — identical to the old behaviour, and always correct under `next dev`
 * where the compiled copy tracks the file.
 */

import "server-only";

import { readFile } from "node:fs/promises";
import { defineCatalog, type CatalogInput } from "@/lib/catalog/schema";
import { catalogFilePath } from "@/lib/catalog/save";
import compiled from "@/paypal.catalog";

function evaluate(source: string): CatalogInput | null {
  const body = source
    // Drop single-line imports (the generated file has exactly one).
    .replace(/^import[^\n]*$/gm, "")
    .replace(/export\s+default\s+/, "return ");
  try {
    const fn = new Function("defineCatalog", body) as (
      d: typeof defineCatalog,
    ) => unknown;
    const result = fn(defineCatalog);
    if (
      result &&
      typeof result === "object" &&
      (result as CatalogInput).products &&
      (result as CatalogInput).plans
    ) {
      return result as CatalogInput;
    }
  } catch {
    // Unevaluable as plain JS — fall back to the compiled copy.
  }
  return null;
}

/** The current catalog: the file on disk when readable, else the compiled copy. */
export async function loadCatalogInput(): Promise<CatalogInput> {
  let source: string;
  try {
    source = await readFile(catalogFilePath(), "utf8");
  } catch {
    // Missing file (e.g. STUDIO_CATALOG_FILE points at a not-yet-saved path).
    return compiled;
  }
  return evaluate(source) ?? compiled;
}
