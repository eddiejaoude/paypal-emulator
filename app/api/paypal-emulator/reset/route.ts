/**
 * POST /api/paypal-emulator/reset[?seed=samples|none]
 *
 * Factory-resets the current environment, the way the Settings card's
 * "Reset all data" does, for a test harness or an agent that cannot click it
 * (#1258). A thin route over the `resetAllData` Server Action, so the card,
 * this route and MCP `reset_data` take one path: one backup, one delete, one
 * report.
 *
 * The control route convention, which the later control routes copy (the
 * Control API docs page, app/docs/control-api, lists them):
 *
 *   1. `runtime = "nodejs"`: the store is SQLite on disk.
 *   2. The gate is the first statement. `forbiddenLocalControl` for a route
 *      that changes anything (a loopback Host or one listed in
 *      PAYPAL_EMULATOR_TRUSTED_HOSTS, and a loopback or absent Origin: the
 *      trusted hosts never widen the Origin check), `forbiddenTunnel` for a
 *      read. The Server Action behind it runs `assertLocalRequest` as well.
 *   3. Input is parsed here and refused with a 400 before anything changes.
 *   4. The work is the Server Action the dashboard already calls, never a
 *      second implementation.
 *   5. Every refusal is `jsonError`'s `{ name, message }` with a
 *      `PAYPAL_EMULATOR_*` name: a refusal the action returned is a 409, a
 *      throw is a 500 carrying its cause.
 *
 * No body is read. `seed` absent or `samples` reloads the offline sample
 * dataset; `none` leaves the offline store empty until a plain reset or
 * "Reload samples". A sandbox reset never seeds.
 */

import { NextResponse } from "next/server";
import { resetAllData, type ResetDataResult } from "@/app/actions/reset";
import { jsonError } from "@/lib/api-error";
import { parseResetSeed, RESET_SEED_REFUSAL } from "@/lib/data-reset";
import { forbiddenLocalControl } from "@/lib/request-origin";

export const runtime = "nodejs";

const SURFACE = "reset endpoint";

export async function POST(req: Request): Promise<Response> {
  const forbidden = forbiddenLocalControl(req, SURFACE);
  if (forbidden) return forbidden;

  const seed = parseResetSeed(new URL(req.url).searchParams.get("seed"));
  if (!seed) {
    return jsonError(400, "PAYPAL_EMULATOR_BAD_REQUEST", RESET_SEED_REFUSAL);
  }

  let result: ResetDataResult;
  try {
    result = await resetAllData({ seed });
  } catch (err) {
    // The reader gets the cause in one sentence; the log keeps the stack.
    console.error("[paypal-emulator] The reset endpoint failed.", err);
    return jsonError(
      500,
      "PAYPAL_EMULATOR_RESET_FAILED",
      `Reset failed: ${
        err instanceof Error ? err.message : String(err)
      }. Check that the data directory is writable, then try again.`,
    );
  }
  if (!result.success) {
    return jsonError(409, "PAYPAL_EMULATOR_RESET_REFUSED", result.error);
  }
  const { success: _success, ...report } = result;
  return NextResponse.json(report);
}
