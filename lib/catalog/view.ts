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
  type CatalogInput,
  type NormalizedCatalog,
} from "@/lib/catalog/schema";
import { catalogToCode } from "@/lib/catalog/codegen";
import { planCatalog } from "@/lib/catalog/apply";
import {
  isUpdateKind,
  type CatalogDiff,
  type LiveState,
} from "@/lib/catalog/diff";
import { catalogErrorMessage, summarizeDiff } from "@/lib/catalog/present";
import { loadCatalogInput, type CatalogSource } from "@/lib/catalog/load";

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
  /**
   * Where `catalog` came from. "compiled" means paypal.catalog.ts on disk
   * couldn't be used, so everything on the page — including the diff and what
   * Apply would push — describes the build-time copy instead.
   */
  source: CatalogSource;
  /** Why the file on disk was rejected, when there was a file to reject. */
  sourceError?: string;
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
  const { catalog, source, error: sourceError } = await loadCatalogInput();
  const code = catalogToCode(catalog);
  const base = {
    mode,
    catalog,
    code,
    source,
    ...(sourceError ? { sourceError } : {}),
  };

  let normalized: NormalizedCatalog;
  try {
    normalized = normalizeCatalog(catalog);
  } catch (err) {
    return {
      ...base,
      status: "invalid",
      error: catalogErrorMessage(err).message,
    };
  }

  // Apply targets offline and sandbox; live is not enabled, so the page still
  // browses the catalog and shows its code, with a note.
  if (mode === "live") {
    return { ...base, status: "unsupported-env", normalized };
  }

  // Reading sandbox state hits the real API — a network/credential failure
  // shouldn't crash the page; surface it as data.
  try {
    const { diff, live } = await planCatalog();
    const { drift, blocked } = summarizeDiff(diff);
    let status: CatalogStatus;
    if (blocked) {
      status = "blocked";
    } else if (!drift) {
      status = "in-sync";
    } else {
      // If anything of ours already exists (a no-op, or any in-place update),
      // this is drift; if every change is a create, the catalog was never
      // applied here.
      const anyExisting = diff.changes.some(
        (c) => c.kind === "noop" || isUpdateKind(c.kind),
      );
      status = anyExisting ? "drift" : "never-applied";
    }
    return { ...base, status, normalized, diff, live };
  } catch (err) {
    return {
      ...base,
      status: "error",
      normalized,
      error: catalogErrorMessage(err).message,
    };
  }
}
