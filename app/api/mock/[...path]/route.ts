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
import { chaosFailure, getChaosSettings } from "@/lib/emulator/chaos";
import { serverError, type EmulatorResponse } from "@/lib/emulator/wire";
import { sleep } from "@/lib/emulator/failures";
import type { DisputeDocument } from "@/types";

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
  /**
   * The headers the handler declared, which decide how the body goes out:
   * a replayed QR code has to come back as the same `image/png` bytes, not
   * as a JSON serialisation of a Uint8Array.
   */
  headers?: Record<string, string>;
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

/**
 * The dispute actions PayPal specifies as multipart — evidence and messages
 * carry documents, so their JSON travels in an `input` part alongside one
 * part per file. There is no JSON-only way to call provide-evidence, so
 * refusing multipart here would make the endpoint uncallable.
 *
 * Gate 2 (JSON only) exists because multipart is one of the three content
 * types a browser can post cross-origin WITHOUT a preflight. Gate 1 still
 * covers that: such a request carries a non-loopback `Origin` and is
 * refused with a 403 before any body is read (lib/request-origin.ts). What
 * is relaxed here is the encoding, not the origin rule.
 * https://developer.paypal.com/docs/api/customer-disputes/v1/#disputes_provide-evidence
 */
const MULTIPART_DISPUTE_ACTION =
  /^v1\/customer\/disputes\/[^/]+\/(provide-evidence|send-message|make-offer|accept-offer|escalate)$/;

/**
 * A Content-Type header's media type: parameters dropped, lower-cased. Split
 * always yields a head for any input, and `?? ""` is the absent header the
 * three predicates below already treat as "no type".
 */
function mediaType(value: string | null): string {
  return (value ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

/** True for `multipart/form-data` and PayPal's `multipart/related` alias. */
function isMultipartContentType(value: string | null): boolean {
  const type = mediaType(value);
  return (
    type === "multipart/form-data" ||
    type === "multipart/related" ||
    type === "multipart/mixed"
  );
}

/** True for `application/json` and its `+json` suffixes, parameters ignored. */
function isJsonContentType(value: string | null): boolean {
  const type = mediaType(value);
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
  if (
    MULTIPART_DISPUTE_ACTION.test(path) &&
    isMultipartContentType(contentType)
  ) {
    return null;
  }
  return NextResponse.json(
    {
      name: "UNSUPPORTED_MEDIA_TYPE",
      message:
        "Emulator requests that carry a body must send " +
        "Content-Type: application/json (PayPal's dispute evidence and " +
        "message endpoints also accept multipart/form-data).",
    },
    { status: 415 },
  );
}

/** True for `application/x-www-form-urlencoded`, parameters ignored. */
function isFormContentType(value: string | null): boolean {
  return mediaType(value) === "application/x-www-form-urlencoded";
}

/**
 * The largest multipart body the emulator will read, refused on the declared
 * content length before a byte is parsed. Studio keeps no uploads — a
 * document is stored as its name and size — so there is nothing to gain by
 * buffering a large file, and a development tool should not be a place to
 * push megabytes into.
 */
const MULTIPART_MAX_BYTES = 10 * 1024 * 1024;

/** PayPal's 413, for a multipart body past the emulator's cap. */
function refuseOversizeBody(req: Request): NextResponse | null {
  const declared = Number(req.headers.get("content-length"));
  if (!Number.isFinite(declared) || declared <= MULTIPART_MAX_BYTES) {
    return null;
  }
  if (!isMultipartContentType(req.headers.get("content-type"))) return null;
  return NextResponse.json(
    {
      name: "REQUEST_ENTITY_TOO_LARGE",
      message:
        `The request body exceeds the emulator's ` +
        `${MULTIPART_MAX_BYTES / (1024 * 1024)} MB multipart limit. Studio ` +
        "records a document's name and size and stores no file contents.",
    },
    { status: 413 },
  );
}

/**
 * A JSON object parsed from text, or `{}` when it is neither — the multipart
 * `input` part, whose absence or emptiness the handler's own validation
 * reports as the missing fields it is.
 */
function jsonObject(text: string): Record<string, unknown> {
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * The parsed request: the JSON body every handler reads, plus the documents
 * a multipart request carried. `documents` is metadata only — name, size and
 * declared type — because that is all a dispute response shows and all
 * Studio has any business keeping.
 *
 * `body` is null when the request DECLARED JSON and sent something that is
 * not: unparseable text, or a scalar where PayPal's schema has an object or
 * an array. A JSON Patch body is an array, and an array is handed through as
 * it arrived.
 */
interface ParsedRequest {
  body: Record<string, unknown> | null;
  documents: DisputeDocument[];
}

async function readBody(req: Request, path: string): Promise<ParsedRequest> {
  if (req.method === "GET" || req.method === "HEAD") {
    return { body: {}, documents: [] };
  }

  // PayPal's OAuth endpoint is form-encoded — that's how every server SDK
  // posts it — and the emulator has to read `grant_type` out of it, so this
  // is the one path where a form body is parsed. Everywhere else, only a
  // DECLARED JSON body is: guessing the encoding is what let a cross-origin
  // text/plain POST drive the emulator.
  const contentType = req.headers.get("content-type");
  if (FORM_ENCODED_PATHS.has(path) && isFormContentType(contentType)) {
    return {
      body: Object.fromEntries(new URLSearchParams(await req.text())),
      documents: [],
    };
  }

  // A dispute action's multipart body: the JSON in the `input` part, one
  // part per document (PayPal's own samples name them file1, file2, …).
  if (
    MULTIPART_DISPUTE_ACTION.test(path) &&
    isMultipartContentType(contentType)
  ) {
    return readMultipartBody(req);
  }

  if (!isJsonContentType(contentType)) return { body: {}, documents: [] };
  // A declared JSON body that is not JSON — or is a scalar where PayPal's
  // schema has an object or an array — reads as null, which the caller
  // answers with PayPal's 400 MALFORMED_REQUEST_JSON.
  try {
    const text = await req.text();
    if (!text.trim()) return { body: {}, documents: [] };
    const parsed: unknown = JSON.parse(text);
    return {
      body:
        parsed && typeof parsed === "object"
          ? (parsed as Record<string, unknown>)
          : null,
      documents: [],
    };
  } catch {
    return { body: null, documents: [] };
  }
}

async function readMultipartBody(req: Request): Promise<ParsedRequest> {
  let body: Record<string, unknown> = {};
  const documents: DisputeDocument[] = [];
  try {
    const form = await req.formData();
    for (const [field, value] of form.entries()) {
      // curl's `-F 'input={…};type=application/json'` arrives as a string
      // part; a client that gives it a filename arrives as a file. Both are
      // the same JSON part.
      if (field === "input") {
        body = jsonObject(
          typeof value === "string" ? value : await value.text(),
        );
        continue;
      }
      if (typeof value === "string") continue;
      documents.push({
        name: value.name || field,
        size: value.size,
        ...(value.type ? { contentType: value.type } : {}),
      });
    }
  } catch {
    // A malformed multipart body reads as an empty request, and the
    // handler's own validation answers with PayPal's 400.
  }
  return { body, documents };
}

/**
 * One handler answer as an HTTP response.
 *
 * Four shapes reach this, and the handler's own `content-type` is what tells
 * them apart:
 *
 *   • no body at all — the 204s of the subscription lifecycle, and the
 *     redirect of the browser approve flow
 *   • BYTES with a content-type — the invoice QR code's `image/png`, written
 *     through untouched so `await res.arrayBuffer()` yields a real PNG
 *   • TEXT with a content-type — the webhook signing certificate, which is
 *     PEM that `await res.text()` has to yield verbatim for OpenSSL
 *   • anything else — JSON, which is every other PayPal response
 *
 * Shared with the idempotent replay path, so a replay answers in the same
 * shape as the original rather than in JSON.
 */
function respond(
  status: number,
  payload: unknown,
  headers?: Record<string, string>,
): Response {
  if (status === 204 || (status >= 300 && status < 400)) {
    return new NextResponse(null, { status, headers });
  }
  if (headers?.["content-type"]) {
    if (payload instanceof Uint8Array) {
      // Narrowing from `unknown` widens the buffer type to ArrayBufferLike;
      // BodyInit wants a view over an ArrayBuffer, which these bytes are.
      const bytes = payload as Uint8Array<ArrayBuffer>;
      return new NextResponse(bytes, { status, headers });
    }
    if (typeof payload === "string") {
      return new NextResponse(payload, { status, headers });
    }
  }
  return NextResponse.json(payload, { status, headers });
}

/**
 * The `debug_id` an error envelope carries. Read off the built body rather
 * than minted alongside it, so the id in the log line is the id the caller
 * was handed and a bug report quoting one finds the other.
 */
function debugIdOf(body: unknown): string {
  if (typeof body !== "object" || body === null) return "unknown";
  if (!("debug_id" in body)) return "unknown";
  return typeof body.debug_id === "string" ? body.debug_id : "unknown";
}

/**
 * Run the router, and answer a handler that THREW like PayPal would.
 *
 * Without this the throw escapes as Next's HTML error page — the emulator's
 * one contract is "answer like PayPal", and an SDK that gets `<!DOCTYPE` back
 * reports "invalid JSON" from wherever it happened to be, which points at
 * nothing. #180 was exactly that: an unguarded `JSON.parse` on a stored
 * webhook body 500ed in HTML.
 *
 * Deliberately last-resort, not a substitute for handling: the 500 says it is
 * a Studio bug and the stack goes to the server log under the debug id the
 * caller can quote.
 */
async function routerAnswer(
  req: Request,
  path: string,
  segments: string[],
  body: Record<string, unknown>,
  documents: DisputeDocument[],
): Promise<EmulatorResponse> {
  try {
    return await handleEmulatorRequest(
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
        // The files a multipart dispute action carried, as metadata.
        documents,
      },
    );
  } catch (error) {
    const failure = serverError(
      "The emulator handler failed to answer, which is a Studio bug rather " +
        "than anything wrong with the request. The stack is in Studio's " +
        "server log under this debug_id.",
    );
    console.warn(
      `[studio] emulator handler threw for ${req.method} /${path} ` +
        `(debug_id ${debugIdOf(failure.body)})`,
      error,
    );
    return failure;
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

  // Global chaos — the developer's own "make PayPal awful" switch, applied to
  // EVERY emulated API call before the router sees it, so a flow breaks
  // wherever it is weakest rather than only where a magic amount was planted.
  //
  // The one exemption is the OAuth token exchange: it is auth infrastructure
  // on a different host from the API (api-m vs the token endpoint), not the
  // call under test, and throttling it would just stop the developer getting
  // a token to make the call they actually wanted to watch fail.
  //
  // Deliberately after the offline gate (chaos must never shape a real
  // PayPal answer) and before idempotency: a chaos 429 is transient, so a
  // retry with the same PayPal-Request-Id has to re-execute, exactly like the
  // .29 amount. See lib/chaos.ts.
  if (path !== "v1/oauth2/token") {
    const chaos = await getChaosSettings();
    if (chaos.latencyMs > 0) await sleep(chaos.latencyMs);
    const injected = chaosFailure(chaos);
    if (injected) {
      return respond(injected.status, injected.body, injected.headers);
    }
  }

  const mediaType = refuseContentType(req, path);
  if (mediaType) return mediaType;

  const oversize = refuseOversizeBody(req);
  if (oversize) return oversize;

  // Idempotent replay — before executing anything, but never before the
  // bearer check: a replay is still an API call, and PayPal authenticates
  // every one of them.
  const unauthenticated = emulatorAuthFailure(path, req.headers);
  const requestId = req.headers.get("paypal-request-id");
  const idempotent = !!requestId && IDEMPOTENT_METHODS.has(req.method);
  if (idempotent && !unauthenticated) {
    const cached = cachedReplay(idempotencyKey(req.method, path, requestId));
    if (cached) {
      return respond(
        // A replayed create is a 200, not the original 201: nothing was
        // created this time. Every other status replays as itself.
        cached.status === 201 ? 200 : cached.status,
        cached.body,
        { ...cached.headers, "x-studio-idempotent-replay": "1" },
      );
    }
  }

  const { body, documents } = await readBody(req, path);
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
  } = await routerAnswer(req, path, segments, body, documents);

  // Cache definitive outcomes (2xx and business 4xx) for replay. 429/5xx are
  // transient — a retry with the same id must re-execute — and so is a 401:
  // the retry an SDK makes after refreshing its token carries the SAME
  // request id, and must not be answered with the cached refusal.
  if (idempotent && status !== 429 && status !== 401 && status < 500) {
    const cache = idempotencyCache();
    cache.set(idempotencyKey(req.method, path, requestId), {
      status,
      body: payload,
      ...(headers ? { headers } : {}),
      storedAt: Date.now(),
    });
    // Bounded: evict oldest entries (Map preserves insertion order).
    while (cache.size > IDEMPOTENCY_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  return respond(status, payload, headers);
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
