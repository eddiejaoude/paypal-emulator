/**
 * Catalog-as-code control endpoint — the CLI (scripts/catalog.mjs) is a thin
 * client to this route, so there is exactly one code path to PayPal:
 *
 *   GET  /api/catalog/status?env=offline   → summary (in sync / drift / blocked)
 *   POST /api/catalog/plan   { env }        → full dry-run diff, no writes
 *   POST /api/catalog/apply  { env }        → reconcile the environment
 *
 * The requested env must match the mode PayPal Emulator is running in — PayPal Emulator decides
 * its mode from credentials + the persisted data source (lib/env), and this
 * route never overrides that.
 *
 * Every verb, including GET, passes the same local-control gate the MCP
 * endpoint uses (loopback or trusted Host + loopback-or-absent Origin): `apply` mutates a
 * real sandbox, and `status`/`plan` report what a developer's account holds.
 */

import { NextResponse } from "next/server";
import { getMode } from "@/lib/env";
import { snapshotRefusal } from "@/lib/mode-copy";
import { sandboxSnapshotActive } from "@/lib/state-store";
import { forbiddenLocalControl } from "@/lib/request-origin";
import { planCatalog, applyCatalog } from "@/lib/catalog/apply";
import { summarizeDiff, catalogErrorMessage } from "@/lib/catalog/present";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ action: string }> };

function errorBody(name: string, message: string, status: number) {
  return NextResponse.json({ name, message }, { status });
}

/**
 * The environments the CLI may ask for. PayPal Emulator has no live mode (#274), and
 * `live` used to be a real target here, so a stale `catalog:apply -- live`
 * has to be told that rather than be measured against the running mode: the
 * mismatch answer below reads "restart PayPal Emulator in live mode", which is now
 * advice to do something that refuses to boot.
 */
const TARGETABLE_ENVS = ["offline", "sandbox"];

/**
 * Reject an env the CLI cannot target at all, then the sandbox snapshot, then
 * one that doesn't match PayPal Emulator's running mode.
 *
 * The snapshot (#292) refuses every verb, `status` and `plan` included: all
 * three read the live catalog from PayPal (lib/catalog/apply.ts planCatalog),
 * and the snapshot makes no network calls.
 */
async function envRefusal(
  requested: string | null,
): Promise<NextResponse | null> {
  if (requested && !TARGETABLE_ENVS.includes(requested)) {
    return errorBody(
      "CATALOG_ENV_UNKNOWN",
      `Unknown environment "${requested}". PayPal Emulator has no live mode: ` +
        `target offline or sandbox.`,
      400,
    );
  }
  if (sandboxSnapshotActive()) {
    return errorBody(
      "PAYPAL_EMULATOR_SANDBOX_SNAPSHOT",
      snapshotRefusal("Checking or applying the catalog"),
      409,
    );
  }
  const mode = await getMode();
  if (requested && requested !== mode) {
    return errorBody(
      "CATALOG_ENV_MISMATCH",
      `You asked for "${requested}", but PayPal Emulator is running in "${mode}" mode. ` +
        `Restart PayPal Emulator in ${requested} mode, or target ${mode}.`,
      409,
    );
  }
  return null;
}

export async function GET(req: Request, ctx: Ctx): Promise<Response> {
  const { action } = await ctx.params;
  if (action !== "status") {
    return errorBody("NOT_FOUND", `Unknown catalog action "${action}".`, 404);
  }
  const forbidden = forbiddenLocalControl(req, "catalog control endpoint");
  if (forbidden) return forbidden;

  const requested = new URL(req.url).searchParams.get("env");
  const refused = await envRefusal(requested);
  if (refused) return refused;

  try {
    const { mode, diff } = await planCatalog();
    return NextResponse.json({ mode, ...summarizeDiff(diff) });
  } catch (err) {
    return mapError(err);
  }
}

export async function POST(req: Request, ctx: Ctx): Promise<Response> {
  const { action } = await ctx.params;
  if (action !== "plan" && action !== "apply") {
    return errorBody("NOT_FOUND", `Unknown catalog action "${action}".`, 404);
  }
  const forbidden = forbiddenLocalControl(req, "catalog control endpoint");
  if (forbidden) return forbidden;

  let requested: string | null = null;
  try {
    const body = (await req.json()) as { env?: unknown };
    requested = typeof body.env === "string" ? body.env : null;
  } catch {
    // No/invalid body — treat env as unspecified (targets the current mode).
  }
  const refused = await envRefusal(requested);
  if (refused) return refused;

  try {
    if (action === "plan") {
      const { mode, diff } = await planCatalog();
      return NextResponse.json({ mode, ...summarizeDiff(diff) });
    }
    const { mode, diff, applied, blocked } = await applyCatalog();
    return NextResponse.json({
      mode,
      ...summarizeDiff(diff),
      // Post-apply truth beats the pre-apply projection: `blocked` is what
      // actually stopped the write, and `applied` is what it did.
      blocked,
      applied,
    });
  } catch (err) {
    return mapError(err);
  }
}

function mapError(err: unknown): NextResponse {
  const { name, message, status } = catalogErrorMessage(err);
  return errorBody(name, message, status);
}
