/**
 * Load the catalog the developer has ON DISK, not the copy the bundler
 * compiled at build time.
 *
 * Why this exists: apply and the dashboard used to `import` paypal.catalog.ts
 * statically, which is stale in two situations —
 *   • under `next start`, a dashboard Save rewrites the file but the running
 *     server keeps the build-time copy, so Apply pushed old data;
 *   • PAYPAL_EMULATOR_CATALOG_FILE (used by the test suites) redirects where Save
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
 * import. That fallback is NEVER silent: it is warned to the server log with
 * the parse error and reported as `source: "compiled"`, so the dashboard can
 * say which catalog it is showing. Serving the build-time copy while the file
 * on disk says something else is the exact stale-data failure this module
 * exists to prevent — the developer has to know it happened.
 */

import "server-only";

import { readFile } from "node:fs/promises";
import { warnOnce } from "@/lib/env";
import { defineCatalog, type CatalogInput } from "@/lib/catalog/schema";
import { catalogFilePath } from "@/lib/catalog/save";
import compiled from "@/paypal.catalog";

/**
 * Where the catalog in play came from. `compiled` means the file on disk was
 * unusable (missing, unreadable, or unevaluable) and the build-time copy is
 * standing in for it.
 */
export type CatalogSource = "disk" | "compiled";

export interface LoadedCatalog {
  catalog: CatalogInput;
  source: CatalogSource;
  /**
   * Why the disk copy was rejected, when there was one to reject. Absent for a
   * clean disk read and for a file that simply isn't there yet (nothing to
   * report — the compiled copy IS the catalog then).
   */
  error?: string;
}

/**
 * Import forms to strip before evaluating. Both span multiple lines: the
 * generated file has a single one-line import, but a hand-written catalog is
 * as likely to have a multi-line `import { a, b } from "…"` — and a leftover
 * `import` line is a SyntaxError that would silently cost the developer their
 * on-disk catalog.
 */
const IMPORT_PATTERNS = [
  // import … from "module";  (the binding list may wrap over lines)
  /^import\s[^;'"]*from\s*(['"])[^'"]*\1\s*;?/gm,
  // import "module";  (side-effect only)
  /^import\s*(['"])[^'"]*\1\s*;?/gm,
];

interface Evaluated {
  catalog: CatalogInput | null;
  error?: string;
}

function evaluate(source: string): Evaluated {
  let body = source;
  for (const pattern of IMPORT_PATTERNS) body = body.replace(pattern, "");
  body = body.replace(/export\s+default\s+/, "return ");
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
      return { catalog: result as CatalogInput };
    }
    return {
      catalog: null,
      error:
        "the file evaluated but produced no catalog: it must " +
        "`export default defineCatalog({ products, plans })`",
    };
  } catch (err) {
    // Unevaluable as plain JS (TypeScript-only syntax, a syntax error, or a
    // defineCatalog validation throw). The message is what the developer needs.
    return {
      catalog: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** The current catalog: the file on disk when readable, else the compiled copy. */
export async function loadCatalogInput(): Promise<LoadedCatalog> {
  const path = catalogFilePath();
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch {
    // Missing file (e.g. PAYPAL_EMULATOR_CATALOG_FILE points at a not-yet-saved path).
    // Nothing has gone wrong: the compiled catalog is the only one there is.
    return { catalog: compiled, source: "compiled" };
  }

  const { catalog, error } = evaluate(source);
  if (catalog) return { catalog, source: "disk" };

  // Keyed by the message, so a NEW failure is reported even after an earlier
  // one — while a per-request re-read of the same broken file stays quiet.
  warnOnce(
    `catalog-file-unevaluable:${error}`,
    `[paypal-emulator] Could not evaluate ${path}: ${error}\n` +
      "  Serving the catalog compiled into the build instead, which may be " +
      "out of date. Apply, drift and the dashboard all use that copy until " +
      "the file parses again.",
  );
  return { catalog: compiled, source: "compiled", error };
}
