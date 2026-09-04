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
import {
  emulatorAuthFailure,
  handleEmulatorRequest,
} from "@/lib/emulator/handlers";
import { ensureOfflineSeed } from "@/lib/emulator/seed";
import { invalid, validationFailure } from "@/lib/emulator/validate";
import { isOffline } from "@/lib/env";
import { forbiddenOrigin } from "@/lib/request-origin";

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
// original response instead of duplicating the transaction, and answers the
// REPLAY with 200 OK where the original was a 201 Created — Orders v2
// documents that 200 as "a successful response to an idempotent request".
// The emulator honours both so retry logic can be proven offline: the replay
// returns the cached body without re-executing the handler (no second order,
// no second webhook) and is marked with x-studio-idempotent-replay: 1.
//
// Keys expire after six hours, the window PayPal documents for a stored
// request id — an emulator that replayed forever would hide the case where a
// retry days later legitimately creates a second resource.
//
// Transient failures (429/5xx) are deliberately NOT cached — retrying those
// with the same id must re-execute, which is exactly the recovery loop the
// magic .29/.59 amounts exist to teach.
//
// https://developer.paypal.com/api/rest/requests/#link-idempotency
// https://developer.paypal.com/api/rest/integration/orders-api/api-use-cases/advanced

const IDEMPOTENT_METHODS = new Set(["POST", "PATCH"]);
const IDEMPOTENCY_CACHE_MAX = 500;
const IDEMPOTENCY_TTL_MS = 6 * 60 * 60 * 1000;

interface CachedResponse {
  status: number;
  body: unknown;
  /** When the original response was cached, for the six-hour window. */
  storedAt: number;
}

const globalForIdempotency = globalThis as unknown as {
  __studioIdempotencyCache?: Map<string, CachedResponse>;
};

function idempotencyCache(): Map<string, CachedResponse> {
  return (globalForIdempotency.__studioIdempotencyCache ??= new Map());
}

/**
 * The cached response for this request id, or undefined when there is none —
 * including when the six-hour window has passed, in which case the stale
 * entry is dropped on the way out.
 */
function cachedReplay(key: string): CachedResponse | undefined {
  const cache = idempotencyCache();
  const cached = cache.get(key);
  if (!cached) return undefined;
  if (Date.now() - cached.storedAt > IDEMPOTENCY_TTL_MS) {
    cache.delete(key);
    return undefined;
  }
  return cached;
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

/** True for `application/x-www-form-urlencoded`, parameters ignored. */
function isFormContentType(value: string | null): boolean {
  return (
    (value ?? "").split(";")[0].trim().toLowerCase() ===
    "application/x-www-form-urlencoded"
  );
}

/**
 * The parsed request body, or null when the request DECLARED JSON and sent
 * something that is not: unparseable text, or a scalar where PayPal's schema
 * has an object or an array. A JSON Patch body is an array, and an array is
 * handed through as it arrived.
 */
async function readBody(
  req: Request,
  path: string,
): Promise<Record<string, unknown> | null> {
  if (req.method === "GET" || req.method === "HEAD") return {};

  // PayPal's OAuth endpoint is form-encoded — that's how every server SDK
  // posts it — and the emulator has to read `grant_type` out of it, so this
  // is the one path where a form body is parsed. Everywhere else, only a
  // DECLARED JSON body is: guessing the encoding is what let a cross-origin
  // text/plain POST drive the emulator.
  const contentType = req.headers.get("content-type");
  if (FORM_ENCODED_PATHS.has(path) && isFormContentType(contentType)) {
    return Object.fromEntries(new URLSearchParams(await req.text()));
  }

  if (!isJsonContentType(contentType)) return {};
  try {
    const text = await req.text();
    if (!text.trim()) return {};
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function handle(req: Request): Promise<Response> {
  // Before anything else, and before any body is read: refuse a drive-by.
  const crossOrigin = forbiddenOrigin(req, "emulator");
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

  // Idempotent replay — before executing anything, but never before the
  // bearer check: a replay is still an API call, and PayPal authenticates
  // every one of them.
  const unauthenticated = emulatorAuthFailure(path, req.headers);
  const requestId = req.headers.get("paypal-request-id");
  const idempotent = !!requestId && IDEMPOTENT_METHODS.has(req.method);
  if (idempotent && !unauthenticated) {
    const cached = cachedReplay(idempotencyKey(req.method, path, requestId));
    if (cached) {
      const replayHeaders = { "x-studio-idempotent-replay": "1" };
      // 204s carry no body — NextResponse.json would make them invalid.
      if (cached.status === 204) {
        return new NextResponse(null, { status: 204, headers: replayHeaders });
      }
      return NextResponse.json(cached.body, {
        // A replayed create is a 200, not the original 201: nothing was
        // created this time. Every other status replays as itself.
        status: cached.status === 201 ? 200 : cached.status,
        headers: replayHeaders,
      });
    }
  }

  const body = await readBody(req, path);
  // PayPal answers a body it cannot parse with 400 INVALID_REQUEST /
  // MALFORMED_REQUEST_JSON. The emulator used to read one as `{}` and then
  // report every required field as missing, which turns a one-character
  // client bug into a schema hunt.
  if (body === null) {
    return NextResponse.json(
      validationFailure(
        invalid(
          "MALFORMED_REQUEST_JSON",
          undefined,
          "The request JSON is not well formed.",
        ),
      ).body,
      { status: 400 },
    );
  }
  const {
    status,
    body: payload,
    headers,
  } = await handleEmulatorRequest(
    req.method,
    segments,
    body,
    new URL(req.url).searchParams,
    {
      // Browsers get the buyer approval page from the approve link; scripts
      // (Accept: */*) keep instant approval.
      wantsHtml: req.headers.get("accept")?.includes("text/html") ?? false,
      // Over HTTP the emulator is a PayPal API: the bearer token is checked.
      headers: req.headers,
    },
  );

  // Cache definitive outcomes (2xx and business 4xx) for replay. 429/5xx are
  // transient — a retry with the same id must re-execute — and so is a 401:
  // the retry an SDK makes after refreshing its token carries the SAME
  // request id, and must not be answered with the cached refusal.
  if (idempotent && status !== 429 && status !== 401 && status < 500) {
    const cache = idempotencyCache();
    cache.set(idempotencyKey(req.method, path, requestId), {
      status,
      body: payload,
      storedAt: Date.now(),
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
  // A handler that declared its own content-type is not answering JSON: the
  // webhook signing certificate is PEM text, which `await res.text()` has to
  // yield verbatim for OpenSSL to parse. Written through as-is.
  if (headers?.["content-type"] && typeof payload === "string") {
    return new NextResponse(payload, { status, headers });
  }
  return NextResponse.json(payload, { status, headers });
}

export async function GET(req: Request): Promise<Response> {
  return handle(req);
}
export async function POST(req: Request): Promise<Response> {
  return handle(req);
}
export async function PUT(req: Request): Promise<Response> {
  return handle(req);
}
export async function PATCH(req: Request): Promise<Response> {
  return handle(req);
}
export async function DELETE(req: Request): Promise<Response> {
  return handle(req);
}
export function OPTIONS(): NextResponse {
  return new NextResponse(null, { status: 204 });
}
