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

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, PayPal-Request-Id",
};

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
  // Make sure sample data exists even if the dashboard was never opened.
  await ensureOfflineSeed().catch(() => undefined);

  const segments = segmentsFrom(req);
  const body = await readBody(req);
  const { status, body: payload } = await handleEmulatorRequest(
    req.method,
    segments,
    body,
  );

  return NextResponse.json(payload, { status, headers: CORS_HEADERS });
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
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
