/**
 * Catalog-as-code control endpoint — the CLI (scripts/catalog.mjs) is a thin
 * client to this route, so there is exactly one code path to PayPal:
 *
 *   GET  /api/catalog/status?env=offline   → summary (in sync / drift / blocked)
 *   POST /api/catalog/plan   { env }        → full dry-run diff, no writes
 *   POST /api/catalog/apply  { env }        → reconcile the environment
 *
 * The requested env must match the mode Studio is running in — Studio decides
 * its mode from credentials + the persisted data source (lib/env), and this
 * route never overrides that. Phase 1 supports offline only.
 */

import { NextResponse } from "next/server";
import { getMode } from "@/lib/env";
import {
  planCatalog,
  applyCatalog,
  CatalogEnvError,
} from "@/lib/catalog/apply";
import { hasPendingWork } from "@/lib/catalog/diff";
import { CatalogError } from "@/lib/catalog/schema";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ action: string }> };

function errorBody(name: string, message: string, status: number) {
  return NextResponse.json({ name, message }, { status });
}

/**
 * CSRF guard for the mutating actions: browsers attach an Origin header to
 * cross-origin POSTs, so an Origin that doesn't match the host we were
 * addressed as is a drive-by page (or LAN neighbour) trying to trigger an
 * apply. Non-browser clients — the catalog CLI, curl — send no Origin and
 * pass. Same-origin dashboard fetches (if ever added) pass too.
 */
function crossOriginBlock(req: Request): NextResponse | null {
  const origin = req.headers.get("origin");
  if (!origin) return null;
  const host = req.headers.get("host");
  try {
    if (new URL(origin).host === host) return null;
  } catch {
    // Unparseable Origin — treat as cross-origin.
  }
  return errorBody(
    "CATALOG_FORBIDDEN_ORIGIN",
    "Cross-origin requests to the catalog control endpoint are not allowed.",
    403,
  );
}

/** Reject when the CLI's `env` argument doesn't match Studio's running mode. */
async function envMismatch(
  requested: string | null,
): Promise<NextResponse | null> {
  const mode = await getMode();
  if (requested && requested !== mode) {
    return errorBody(
      "CATALOG_ENV_MISMATCH",
      `You asked for "${requested}", but Studio is running in "${mode}" mode. ` +
        `Restart Studio in ${requested} mode, or target ${mode}.`,
      409,
    );
  }
  return null;
}

export async function GET(req: Request, ctx: Ctx): Promise<NextResponse> {
  const { action } = await ctx.params;
  if (action !== "status") {
    return errorBody("NOT_FOUND", `Unknown catalog action "${action}".`, 404);
  }
  const requested = new URL(req.url).searchParams.get("env");
  const mismatch = await envMismatch(requested);
  if (mismatch) return mismatch;

  try {
    const { mode, diff } = await planCatalog();
    return NextResponse.json({
      mode,
      summary: diff.summary,
      blocked: diff.blocked,
      drift: hasPendingWork(diff),
    });
  } catch (err) {
    return mapError(err);
  }
}

export async function POST(req: Request, ctx: Ctx): Promise<NextResponse> {
  const { action } = await ctx.params;
  if (action !== "plan" && action !== "apply") {
    return errorBody("NOT_FOUND", `Unknown catalog action "${action}".`, 404);
  }
  const forbidden = crossOriginBlock(req);
  if (forbidden) return forbidden;

  let requested: string | null = null;
  try {
    const body = (await req.json()) as { env?: unknown };
    requested = typeof body.env === "string" ? body.env : null;
  } catch {
    // No/invalid body — treat env as unspecified (targets the current mode).
  }
  const mismatch = await envMismatch(requested);
  if (mismatch) return mismatch;

  try {
    if (action === "plan") {
      const { mode, diff } = await planCatalog();
      return NextResponse.json({
        mode,
        changes: diff.changes,
        orphaned: diff.orphaned,
        blocked: diff.blocked,
        summary: diff.summary,
        drift: hasPendingWork(diff),
      });
    }
    const { mode, diff, applied, blocked } = await applyCatalog();
    return NextResponse.json({
      mode,
      applied,
      blocked,
      changes: diff.changes,
      orphaned: diff.orphaned,
      summary: diff.summary,
    });
  } catch (err) {
    return mapError(err);
  }
}

function mapError(err: unknown): NextResponse {
  if (err instanceof CatalogError) {
    // A problem in paypal.catalog.ts itself — fixable by the developer.
    return errorBody("CATALOG_INVALID", err.message, 400);
  }
  if (err instanceof CatalogEnvError) {
    return errorBody("CATALOG_ENV_UNSUPPORTED", err.message, 409);
  }
  const message = err instanceof Error ? err.message : String(err);
  return errorBody("CATALOG_ERROR", message, 500);
}
