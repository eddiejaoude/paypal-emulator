/**
 * Server-side data loader for the Catalog dashboard page. Bundles everything
 * the page needs into one serializable view: the committed catalog, its
 * generated source, the current mode, and (offline) the diff against the
 * emulator. Errors in the catalog file surface as data, not a crash.
 */

import "server-only";

import { getMode, type StudioMode } from "@/lib/env";
import {
  normalizeCatalog,
  CatalogError,
  type CatalogInput,
  type NormalizedCatalog,
} from "@/lib/catalog/schema";
import { catalogToCode } from "@/lib/catalog/codegen";
import { planCatalog } from "@/lib/catalog/apply";
import {
  hasPendingWork,
  type CatalogDiff,
  type LiveState,
} from "@/lib/catalog/diff";
import { loadCatalogInput } from "@/lib/catalog/load";

export type CatalogStatus =
  | "in-sync"
  | "drift"
  | "blocked"
  | "never-applied"
  | "unsupported-env"
  | "invalid"
  | "error";

export interface CatalogView {
  mode: StudioMode;
  status: CatalogStatus;
  /** The committed catalog input — seeds the browse view and the editor. */
  catalog: CatalogInput;
  /** paypal.catalog.ts rendered from the committed catalog. */
  code: string;
  normalized?: NormalizedCatalog;
  diff?: CatalogDiff;
  /** What the environment actually has right now (offline/sandbox). */
  live?: LiveState;
  /** Message when the catalog file itself is invalid. */
  error?: string;
}

export async function loadCatalogView(): Promise<CatalogView> {
  const mode = await getMode();
  // The catalog as it stands ON DISK — a dashboard Save is visible on the next
  // render even under `next start`, where the compiled import would be stale.
  const catalog = await loadCatalogInput();
  const code = catalogToCode(catalog);

  let normalized: NormalizedCatalog;
  try {
    normalized = normalizeCatalog(catalog);
  } catch (err) {
    return {
      mode,
      status: "invalid",
      catalog,
      code,
      error: err instanceof CatalogError ? err.message : String(err),
    };
  }

  // Apply targets offline and sandbox; live is not enabled, so the page still
  // browses the catalog and shows its code, with a note.
  if (mode === "live") {
    return { mode, status: "unsupported-env", catalog, code, normalized };
  }

  // Reading sandbox state hits the real API — a network/credential failure
  // shouldn't crash the page; surface it as data.
  try {
    const { diff, live } = await planCatalog();
    let status: CatalogStatus;
    if (diff.blocked) {
      status = "blocked";
    } else if (!hasPendingWork(diff)) {
      status = "in-sync";
    } else {
      // If anything of ours already exists (a no-op or a price update), this is
      // drift; if every change is a create, the catalog was never applied here.
      const anyExisting = diff.changes.some(
        (c) => c.kind === "noop" || c.kind === "plan-price-update",
      );
      status = anyExisting ? "drift" : "never-applied";
    }
    return { mode, status, catalog, code, normalized, diff, live };
  } catch (err) {
    return {
      mode,
      status: "error",
      catalog,
      code,
      normalized,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
