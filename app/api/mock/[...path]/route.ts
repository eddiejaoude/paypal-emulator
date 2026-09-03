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
import { isCrossOriginBlocked } from "@/lib/request-origin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// ─── Who is allowed to drive the emulator ────────────────────────────────────
//
// The emulator's consumers are server-side integrations: PayPal's SDKs, curl,
// Studio's own client. A browser page must never be one of them — a capture or
// refund here fires a Studio-SIGNED webhook at STUDIO_FORWARD_URL, and the
// seeded ids are fixed and documented, so blind targeting works.
//
// Sending no CORS headers is NOT that defence. CORS gates whether a page may
// READ a response, not whether it may SEND the request: a cross-origin
// `fetch(url, { method: "POST", mode: "no-cors", body })` still arrives and
// still executes. Two gates do the actual work:
//
//   1. Origin — browsers attach `Origin` to every cross-origin request, so a
//      non-loopback Origin is a page the developer visited (or a LAN
//      neighbour) and is refused with a 403. Server-side clients send no
//      Origin and pass; Studio's own dashboard is same-origin and passes.
//   2. Content-Type — a mutation that carries a body must declare
//      `application/json`. Form-encoded, multipart and text/plain are the only
//      content types a browser can post cross-origin without asking
//      permission first, so refusing them forces a preflight — and the
//      deliberately CORS-header-free OPTIONS answer below fails it, so the
//      request is never sent at all.

// ─── PayPal-Request-Id idempotency ───────────────────────────────────────────
//
// Real PayPal: retrying a POST with the SAME PayPal-Request-Id returns the
// original response instead of duplicating the transaction. The emulator
// honours that so retry logic can be proven offline: the replay returns the
// cached {status, body} without re-executing the handler (no second order,
// no second webhook) and is marked with x-studio-idempotent-replay: 1.
//
// Transient failures (429/5xx) are deliberately NOT cached — retrying those
// with the same id must re-execute, which is exactly the recovery loop the
// magic .29/.59 amounts exist to teach.

const IDEMPOTENT_METHODS = new Set(["POST", "PATCH"]);
const IDEMPOTENCY_CACHE_MAX = 500;

interface CachedResponse {
  status: number;
  body: unknown;
}

const globalForIdempotency = globalThis as unknown as {
  __studioIdempotencyCache?: Map<string, CachedResponse>;
};

function idempotencyCache(): Map<string, CachedResponse> {
  return (globalForIdempotency.__studioIdempotencyCache ??= new Map());
}

/** Scoped per method+path, like PayPal — the same id on a different endpoint
 *  is a different request. */
function idempotencyKey(method: string, path: string, id: string): string {
  return `${method} /${path} ${id}`;
}

/** Extract the path segments after /api/mock from the request URL. */
function segmentsFrom(req: Request): string[] {
  const { pathname } = new URL(req.url);
  const stripped = pathname.replace(/^\/api\/mock\/?/, "");
  return stripped
    .split("/")
    .filter(Boolean)
    .map((s) => decodeURIComponent(s));
}

/** Methods that can change emulator state. */
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * PayPal specifies its OAuth endpoint as form-encoded and every server SDK
 * posts it that way, so it is the one emulator POST that cannot demand JSON.
 * It mints a token and mutates nothing.
 */
const FORM_ENCODED_PATHS = new Set(["v1/oauth2/token"]);

/** True for `application/json` and its `+json` suffixes, parameters ignored. */
function isJsonContentType(value: string | null): boolean {
  const type = (value ?? "").split(";")[0].trim().toLowerCase();
  return type === "application/json" || type.endsWith("+json");
}

/** True when the request announces a body: a declared length, or a stream. */
function declaresBody(req: Request): boolean {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > 0) return true;
  return (req.headers.get("transfer-encoding") ?? "").includes("chunked");
}

/** Gate 1 — a request a browser sent from some other origin. */
function refuseCrossOrigin(req: Request): NextResponse | null {
  if (!isCrossOriginBlocked(req)) return null;
  return NextResponse.json(
    {
      name: "STUDIO_FORBIDDEN_ORIGIN",
      message:
        "Cross-origin requests to the emulator are not allowed. The " +
        "emulator serves server-side integrations, which send no Origin " +
        "header.",
    },
    { status: 403 },
  );
}

/**
 * Gate 2 — a mutation that carries a body must declare `application/json`.
 *
 * Bodyless mutations stay allowed: a capture, a void and a full refund all
 * take no body at real PayPal, and Studio's own API client sends none either.
 */
function refuseContentType(req: Request, path: string): NextResponse | null {
  if (!MUTATING_METHODS.has(req.method)) return null;
  if (FORM_ENCODED_PATHS.has(path)) return null;
  const contentType = req.headers.get("content-type");
  if (!contentType && !declaresBody(req)) return null;
  if (isJsonContentType(contentType)) return null;
  return NextResponse.json(
    {
      name: "UNSUPPORTED_MEDIA_TYPE",
      message:
        "Emulator requests that carry a body must send " +
        "Content-Type: application/json.",
    },
    { status: 415 },
  );
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  if (req.method === "GET" || req.method === "HEAD") return {};
  // Only a DECLARED JSON body is parsed. Guessing the encoding is what let a
  // cross-origin text/plain POST drive the emulator; every other body here is
  // either absent or already refused by the gate above.
  if (!isJsonContentType(req.headers.get("content-type"))) return {};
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
  // Before anything else, and before any body is read: refuse a drive-by.
  const crossOrigin = refuseCrossOrigin(req);
  if (crossOrigin) return crossOrigin;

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
  const path = segments.join("/");

  const mediaType = refuseContentType(req, path);
  if (mediaType) return mediaType;

  // Idempotent replay — before executing anything.
  const requestId = req.headers.get("paypal-request-id");
  const idempotent = !!requestId && IDEMPOTENT_METHODS.has(req.method);
  if (idempotent) {
    const cached = idempotencyCache().get(
      idempotencyKey(req.method, path, requestId),
    );
    if (cached) {
      const replayHeaders = { "x-studio-idempotent-replay": "1" };
      // 204s carry no body — NextResponse.json would make them invalid.
      if (cached.status === 204) {
        return new NextResponse(null, { status: 204, headers: replayHeaders });
      }
      return NextResponse.json(cached.body, {
        status: cached.status,
        headers: replayHeaders,
      });
    }
  }

  const body = await readBody(req);
  const {
    status,
    body: payload,
    headers,
  } = await handleEmulatorRequest(
    req.method,
    segments,
    body,
    new URL(req.url).searchParams,
    // Browsers get the buyer approval page from the approve link; scripts
    // (Accept: */*) keep instant approval.
    { wantsHtml: req.headers.get("accept")?.includes("text/html") ?? false },
  );

  // Cache definitive outcomes (2xx and business 4xx) for replay. 429/5xx are
  // transient — a retry with the same id must re-execute.
  if (idempotent && status !== 429 && status < 500) {
    const cache = idempotencyCache();
    cache.set(idempotencyKey(req.method, path, requestId), {
      status,
      body: payload,
    });
    // Bounded: evict oldest entries (Map preserves insertion order).
    while (cache.size > IDEMPOTENCY_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  // Real PayPal's subscription lifecycle actions return 204 No Content;
  // redirects (the browser approve flow) carry no JSON body either.
  if (status === 204 || (status >= 300 && status < 400)) {
    return new NextResponse(null, { status, headers });
  }
  return NextResponse.json(payload, { status, headers });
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
