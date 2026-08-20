/**
 * PayPal API emulator endpoint — POST/GET to /api/mock/* behaves like PayPal's
 * REST API, backed by Studio's seeded SQLite store.
 *
 * Point a server-side integration here to build with no PayPal account and no
 * internet:
 *
 *   PAYPAL_API_BASE=http://localhost:2999/api/mock
 *
 * See the Connect wizard (/dashboard/connect) for copy-paste setup.
 */

import { NextResponse } from "next/server";
import { handleEmulatorRequest } from "@/lib/emulator/handlers";
import { ensureOfflineSeed } from "@/lib/emulator/seed";
import { isOffline } from "@/lib/env";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Deliberately NO CORS headers: the emulator's consumers are server-side
// integrations, which never send CORS preflights. A wildcard here would let
// any web page the developer visits drive the emulator from browser JS —
// creating orders, firing webhooks at STUDIO_FORWARD_URL — so browsers are
// simply not a supported client.

/** Extract the path segments after /api/mock from the request URL. */
function segmentsFrom(req: Request): string[] {
  const { pathname } = new URL(req.url);
  const stripped = pathname.replace(/^\/api\/mock\/?/, "");
  return stripped
    .split("/")
    .filter(Boolean)
    .map((s) => decodeURIComponent(s));
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  if (req.method === "GET" || req.method === "HEAD") return {};
  try {
    const text = await req.text();
    if (!text.trim()) return {};
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function handle(req: Request): Promise<NextResponse> {
  // The emulator writes orders and subscribers into the same tables as synced
  // PayPal data, so serving it while Studio shows real data would mix fake
  // records into it. Refuse with a clear pointer instead.
  if (!(await isOffline())) {
    return NextResponse.json(
      {
        name: "STUDIO_EMULATOR_DISABLED",
        message:
          "Studio is showing real PayPal data, so the emulator is disabled " +
          "to keep sample records out of it. Point your app at PayPal's " +
          "sandbox (see the Connect tab), or load sample data in Studio's " +
          "settings to switch back to offline mode.",
      },
      { status: 409 },
    );
  }

  // Make sure sample data exists even if the dashboard was never opened.
  await ensureOfflineSeed().catch(() => undefined);

  const segments = segmentsFrom(req);
  const body = await readBody(req);
  const { status, body: payload } = await handleEmulatorRequest(
    req.method,
    segments,
    body,
    new URL(req.url).searchParams,
  );

  return NextResponse.json(payload, { status });
}

export async function GET(req: Request): Promise<NextResponse> {
  return handle(req);
}
export async function POST(req: Request): Promise<NextResponse> {
  return handle(req);
}
export async function PUT(req: Request): Promise<NextResponse> {
  return handle(req);
}
export async function PATCH(req: Request): Promise<NextResponse> {
  return handle(req);
}
export async function DELETE(req: Request): Promise<NextResponse> {
  return handle(req);
}
export function OPTIONS(): NextResponse {
  return new NextResponse(null, { status: 204 });
}
