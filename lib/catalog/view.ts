/**
 * Server-side data loader for the Catalog dashboard page. Bundles everything
 * the page needs into one serializable view: the committed catalog, its
 * generated source, the current mode, and (offline) the diff against the
 * emulator. Errors in the catalog file surface as data, not a crash.
 */

import "server-only";

import { getMode, type PayPalEmulatorMode } from "@/lib/env";
import { sandboxSnapshotActive } from "@/lib/state-store";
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
import {
  loadCatalogInput,
  type CatalogSource,
  type LoadedCatalog,
} from "@/lib/catalog/load";
import compiled from "@/paypal.catalog";

export type CatalogStatus =
  | "in-sync"
  | "drift"
  | "blocked"
  | "never-applied"
  | "invalid"
  | "error"
  /**
   * PayPal Emulator cannot use the path PAYPAL_EMULATOR_CATALOG_FILE names, so there is no
   * catalog to show and nothing to diff. Distinct from `error`, which means
   * the ENVIRONMENT could not be read: the banner for that one says
   * "Couldn't read what the offline emulator currently has", which would be
   * a wrong sentence for a variable the developer has to fix (#371).
   */
  | "misconfigured"
  /**
   * The sandbox snapshot (#292): the catalog is shown, the comparison is not
   * made, because it reads the live catalog from PayPal and the snapshot makes
   * no calls. Not `error`: nothing failed, and that status hides the catalog
   * and says PayPal Emulator could not read PayPal.
   */
  | "snapshot";

export interface CatalogView {
  mode: PayPalEmulatorMode;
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
  //
  // The try is for ONE failure, and it is a configuration fault rather than a
  // catalog one: `loadCatalogInput` answers a missing or unevaluable file with
  // the compiled copy and an `error` field, so the only thing it throws is a
  // refused PAYPAL_EMULATOR_CATALOG_FILE (#255). Left to propagate, that threw out of
  // this Server Component into app/dashboard/error.tsx, which renders
  // `error.message` — and React replaces a Server Component's message with a
  // digest in a production build, so under `next start` the one page the
  // developer was looking at said "unexpected error" while the sentence
  // naming the variable went to the terminal (#371). Every other failure this
  // loader meets is already data; this one is now too.
  let loaded: LoadedCatalog;
  try {
    loaded = await loadCatalogInput();
  } catch (err) {
    // No catalog to show, and deliberately not a half-page: the status is
    // what hides Apply and renders the message (app/dashboard/catalog/
    // page.tsx). The compiled copy fills the fields the view type requires,
    // the same copy `loadCatalogInput` itself falls back to, and nothing
    // renders it while the status says error.
    return {
      mode,
      status: "misconfigured",
      catalog: compiled,
      code: catalogToCode(compiled),
      source: "compiled",
      error: catalogErrorMessage(err).message,
    };
  }
  const { catalog, source, error: sourceError } = loaded;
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

  // The comparison below reads the live catalog from PayPal, which the
  // sandbox snapshot (#292) never does. The catalog itself still renders;
  // only the diff, and with it Apply, waits for the snapshot to end.
  if (sandboxSnapshotActive()) {
    return { ...base, status: "snapshot", normalized };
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
