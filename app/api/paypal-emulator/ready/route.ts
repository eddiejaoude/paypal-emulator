/**
 * GET /api/paypal-emulator/ready
 *
 * The readiness probe a test harness waits on before its first request
 * (#1258): `200 { "ready": true, "mode": "offline" | "sandbox" }` once the
 * current environment's database is open and, offline, the sample dataset
 * is loaded, so a request made after it sees the samples. Scripts used to
 * poll the workflows list or the health summary instead, and the health
 * summary can wait three seconds and exchange a PayPal token.
 *
 * This makes no network call: it opens the database (`getDb()`, schema
 * ensured) and awaits `ensureOfflineSeed()`, the self-heal every emulator
 * request already runs, which respects a `seed=none` reset. A store that
 * cannot open answers `503 PAYPAL_EMULATOR_NOT_READY` with the cause.
 *
 * Read-only, so the Host gate alone (`forbiddenTunnel`); see the control
 * route convention in app/api/paypal-emulator/reset/route.ts.
 */

import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api-error";
import { getDb } from "@/lib/db";
import { ensureOfflineSeed } from "@/lib/emulator/seed";
import { getMode } from "@/lib/env";
import { forbiddenTunnel } from "@/lib/request-origin";

export const runtime = "nodejs";

export async function GET(req: Request): Promise<Response> {
  const forbidden = forbiddenTunnel(req, "readiness probe");
  if (forbidden) return forbidden;

  try {
    // Opened first and on its own: ensureOfflineSeed reads the store through
    // a probe that treats a failure as "has data", which would answer ready
    // for a database that cannot open.
    await getDb();
    await ensureOfflineSeed();
    return NextResponse.json({ ready: true, mode: await getMode() });
  } catch (err) {
    return jsonError(
      503,
      "PAYPAL_EMULATOR_NOT_READY",
      `PayPal Emulator is not ready: its database did not open or load (${
        err instanceof Error ? err.message : String(err)
      }). Check that the data directory exists and is writable, then ask again.`,
    );
  }
}
