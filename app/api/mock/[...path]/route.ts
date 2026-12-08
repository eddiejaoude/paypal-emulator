/**
 * PayPal API emulator endpoint — POST/GET to /api/mock/* behaves like PayPal's
 * REST API, backed by PayPal Emulator's seeded SQLite store.
 *
 * This is the emulator's direct route: it answers like PayPal with no account
 * and no internet, but records nothing. A developer's app should point at the
 * recording proxy in front of it instead, which the Connect wizard
 * (/dashboard/connect) hands out (#1016):
 *   PAYPAL_API_BASE=http://localhost:2999/api/paypal
 * Calls made straight here never appear on API Requests or Journeys.
 */

import { NextResponse } from "next/server";
import {
  emulatorAuthFailure,
  handleEmulatorRequest,
} from "@/lib/emulator/handlers";
import { ensureOfflineSeed } from "@/lib/emulator/seed";
import {
  replayRuleFor,
  replayReadSegments,
  replayResourceId,
  replayStatusFor,
  type ReplayRule,
} from "@/lib/emulator/idempotent-replay";
import { invalid, validationFailure } from "@/lib/emulator/validate";
import { findOperation } from "@/lib/emulator/openapi";
import {
  requestPreference,
  shapeForPreference,
  VOID_OPERATION,
  voidRepresentation,
  type Preferred,
} from "@/lib/emulator/prefer";
import { isOffline } from "@/lib/env";
import { snapshotRefusal } from "@/lib/mode-copy";
import { bodyDebugId } from "@/lib/paypal-errors";
import { sandboxSnapshotActive } from "@/lib/state-store";
import { forbiddenLocalControl, forbiddenTunnel } from "@/lib/request-origin";
import { chaosFailure, getChaosSettings } from "@/lib/emulator/chaos";
import {
  debugId,
  serverError,
  type EmulatorResponse,
} from "@/lib/emulator/wire";
import { sleep } from "@/lib/sleep";
import type { DisputeDocument } from "@/types";

export const runtime = "nodejs";

// ─── Who is allowed to drive the emulator ────────────────────────────────────
//
// The emulator's consumers are server-side integrations: PayPal's SDKs, curl,
// PayPal Emulator's own client. A browser page must never be one of them — a capture or
// refund here fires a PayPal Emulator-SIGNED webhook at PAYPAL_EMULATOR_FORWARD_URL, and the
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
//      Origin and pass; PayPal Emulator's own dashboard is same-origin and passes.
//   2. Content-Type — a mutation that carries a body must declare
//      `application/json`. Form-encoded, multipart and text/plain are the only
//      content types a browser can post cross-origin without asking
//      permission first, so refusing them forces a preflight — and the
//      deliberately CORS-header-free OPTIONS answer below fails it, so the
//      request is never sent at all.
//
// Ahead of both, every verb refuses a request that did not come from this
// machine or a PAYPAL_EMULATOR_TRUSTED_HOSTS host (#1186): any other Host or a Cloudflare edge header (#944). proxy.ts
// already answers a tunneled request with an empty 404, but that is one gate
// and not the authorization: a regression in it would otherwise put the
// emulator, and the signed webhooks it fires, behind the public tunnel URL.

// ─── PayPal-Request-Id idempotency ───────────────────────────────────────────
//
// Real PayPal: retrying a POST with the SAME PayPal-Request-Id returns that
// request's outcome instead of duplicating the transaction. What the replay
// ANSWERS is per operation, not global — the status, whether the body is the
// resource as it is now or the original bytes, and how long the id is
// remembered all come from lib/emulator/idempotent-replay.ts, which carries
// one row per POST and PATCH in its hand-maintained list, with the PayPal
// sentence behind it or the word `approximation` where PayPal documents
// nothing.
//
// The two rules that are the emulator's own, and are why the cache exists:
// the replay never re-executes the handler (no second order, no second
// webhook), and it is marked with x-paypal-emulator-idempotent-replay: 1.
//
// A replayed body is re-read through the emulator's own GET handler where its
// row says so, because PayPal's guideline is explicit that a replay is not a
// recording: "PayPal provides the status of a request at the current time and
// not the status of the original request." A create replayed after the buyer
// approved therefore shows APPROVED. The frozen body stays in the cache as
// the fallback whenever the re-read cannot answer: a resource deleted or
// reset away, and a read that throws (see replayBody).
//
// Transient failures (429/5xx) are deliberately NOT cached — retrying those
// with the same id must re-execute, which is exactly the recovery loop the
// magic .29/.59 amounts exist to teach.
//
// Two requests with the SAME id in flight AT ONCE are the concurrent case the
// cache alone cannot catch: neither has been written yet, so both would run,
// create two orders and fire two webhooks. A reservation (below) holds the key
// while the first runs; a concurrent duplicate awaits that result and replays
// it, so simultaneous retries collapse to one execution exactly as a
// sequential retry does. A first request that ends 429/5xx/401 releases the
// reservation, so its retry re-executes rather than replaying a failure.
//
// https://developer.paypal.com/reference/guidelines/idempotency/
// https://developer.paypal.com/api/rest/requests/#link-idempotency
// https://developer.paypal.com/api/rest/integration/orders-api/api-use-cases/advanced

const IDEMPOTENT_METHODS = new Set(["POST", "PATCH"]);
const IDEMPOTENCY_CACHE_MAX = 500;

interface CachedResponse {
  status: number;
  body: unknown;
  /**
   * The headers the handler declared, which decide how the body goes out:
   * a replayed QR code has to come back as the same `image/png` bytes, not
   * as a JSON serialisation of a Uint8Array.
   */
  headers?: Record<string, string>;
  /** When the original response was cached, for this operation's window. */
  storedAt: number;
}

/**
 * What a request in flight promises a duplicate waiting on it: the response to
 * replay, or null for "nothing replayable happened, run it yourself" (a
 * 429/5xx/401, a body that would not parse, an unexpected throw).
 */
type InflightReservation = Promise<EmulatorResponse | null>;

const globalForIdempotency = globalThis as unknown as {
  __paypalEmulatorIdempotencyCache?: Map<string, CachedResponse>;
  __paypalEmulatorIdempotencyInflight?: Map<string, InflightReservation>;
};

function idempotencyCache(): Map<string, CachedResponse> {
  return (globalForIdempotency.__paypalEmulatorIdempotencyCache ??= new Map());
}

/**
 * Requests with a given id that are executing right now. Parallel to the replay
 * cache and stashed on globalThis the same way, so HMR does not split it into
 * two maps. Entries are added as a request starts and removed as it settles
 * (see handle), so the map never grows past the requests currently in flight.
 */
function inflightReservations(): Map<string, InflightReservation> {
  return (globalForIdempotency.__paypalEmulatorIdempotencyInflight ??=
    new Map());
}

/**
 * The cached response for this request id, or undefined when there is none —
 * including when this operation's retention window has passed, in which case
 * the stale entry is dropped on the way out. The window is per API: three
 * hours for a vault token, thirty days for a payout, six hours where PayPal
 * publishes nothing (lib/emulator/idempotent-replay.ts).
 */
function cachedReplay(
  key: string,
  rule: ReplayRule,
): CachedResponse | undefined {
  const cache = idempotencyCache();
  const cached = cache.get(key);
  if (!cached) return undefined;
  if (Date.now() - cached.storedAt > rule.retentionMs.value) {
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

/** Definitive outcomes are cached and replayed; the transient 429/5xx and the
 *  401 an SDK retries after a token refresh are not, so a retry re-executes
 *  rather than replaying a failure. One predicate for both the cache-write and
 *  the concurrent-reservation decisions, so they cannot drift. */
function isReplayableStatus(status: number): boolean {
  return status !== 429 && status !== 401 && status < 500;
}

/**
 * Shape a cached or just-completed response as an idempotent replay.
 *
 * Three things happen here, and all three come from the operation's row:
 * the status (a create's 201 replays as the 200 its API documents, while a
 * cached refusal replays as the refusal it was), the body (re-read from the
 * store where the row says the replay shows current state, the original bytes
 * where it does not), and the marker header that tells a caller this was a
 * replay. Shared by the sequential cache-hit path and the concurrent
 * in-flight path so both answer a duplicate identically.
 *
 * A fourth comes from the REPLAY rather than the row: its own `Prefer`.
 * Sandbox answers a replay in the shape the replay asks for, not the shape
 * the original asked for (measured, #847: a create sent with no header and
 * replayed with `return=representation` answered the whole order, and one
 * sent with it and replayed without answered id, status and links). Every
 * operation that declares `Prefer` and answers a body re-reads its resource
 * on replay, so the re-read is the full resource and minimal is cut from it
 * here. The void answers no body, so its row replays nothing: a void replayed
 * with `return=representation` re-reads the authorization here instead and
 * answers what a first void asking for it answers (voidReplayRepresentation).
 * A re-read that fails, in either case, falls back to the original answer
 * in the original's shape, as replayBody says.
 */
async function replayResponse(
  entry: {
    status: number;
    body: unknown;
    headers?: Record<string, string>;
  },
  rule: ReplayRule,
  preferred: Preferred | null,
  segments: string[],
): Promise<Response> {
  const replayed = {
    status: replayStatusFor(rule, entry.status),
    body: await replayBody(entry, rule),
  };
  const authorizationId = segments[3];
  const voided =
    preferred?.operation === VOID_OPERATION &&
    preferred.preference === "representation" &&
    replayed.status === 204 &&
    authorizationId !== undefined
      ? await voidReplayRepresentation(authorizationId, rule)
      : null;
  const { status, body } =
    voided ?? (preferred ? shapeForPreference(preferred, replayed) : replayed);
  return respond(status, body, {
    ...entry.headers,
    "x-paypal-emulator-idempotent-replay": "1",
  });
}

/**
 * The void's `return=representation` answer on a replay: the authorization
 * it voided, read now, as handleEmulatorRequest builds it for a first void.
 * Null when the read does not answer 200 or throws, so the replay keeps the
 * 204 its row records rather than turning into a 404 or a 500.
 */
async function voidReplayRepresentation(
  authorizationId: string,
  rule: ReplayRule,
): Promise<EmulatorResponse | null> {
  try {
    const read = await handleEmulatorRequest(
      "GET",
      ["v2", "payments", "authorizations", authorizationId],
      {},
    );
    return read.status === 200 ? voidRepresentation(read) : null;
  } catch (error) {
    console.warn(
      "%s",
      "[paypal-emulator] idempotent replay could not re-read the authorization for " +
        `${rule.operation}, answering the original 204`,
      error,
    );
    return null;
  }
}

/**
 * The resource as it is NOW for a row that says so, and the original body for
 * every other row.
 *
 * The re-read goes through the router, so a replay renders exactly what a GET
 * renders rather than through a second renderer that could drift from it.
 *
 * It carries no headers, because the caller has already passed the bearer
 * check that guards this replay — and because nothing a replay re-reads is
 * caller-scoped for a header to reach: a merchant token's record in
 * tokenStore() is its kind and expiry and nothing else (lib/emulator/auth.ts;
 * only a login token carries a user, and the router refuses one on every
 * route a replay re-reads), and the idempotency key above is
 * method + path + id with no caller in it. So this GET reads nothing the
 * caller could not have read itself with the bearer it just presented. If
 * per-caller scoping ever arrives it has to land on the KEY first, because a
 * second caller reusing another caller's request id is handed the cached body
 * — frozen or re-read alike — before this re-read matters at all. Forwarding
 * the retry's own headers would be wrong even then: its PayPal-Mock-Response
 * would then apply to the GET, so a retry that asked for a failure would
 * corrupt the read of a resource that is perfectly fine.
 *
 * The frozen body is the fallback in three cases, not one: a read that answers
 * non-2xx because the resource is GONE (deleted, or reset away with the
 * store), an id that cannot be found in the stored body at all, and a read
 * that THROWS (a read mid-reset, a locked libsql file, a stored row that no
 * longer parses). None of the three turns a replay into a 404 or a 500: the
 * request did happen, and the original answer is the most honest thing left to
 * say about it. The throw is warned rather than swallowed, the way
 * routerAnswer warns, so a degraded replay is visible in the server log.
 */
async function replayBody(
  entry: { status: number; body: unknown },
  rule: ReplayRule,
): Promise<unknown> {
  const id = replayResourceId(rule, entry.status, entry.body);
  if (id === null) return entry.body;

  try {
    const read = await handleEmulatorRequest(
      "GET",
      replayReadSegments(rule, id),
      {},
    );
    return read.status >= 200 && read.status < 300 ? read.body : entry.body;
  } catch (error) {
    // Both replayResponse call sites run BEFORE handle's try, so an escaping
    // throw here would be Next's HTML 500 — the #180 failure mode routerAnswer
    // exists to prevent, on a request that already succeeded once.
    console.warn(
      "%s",
      "[paypal-emulator] idempotent replay could not re-read the resource for " +
        `${rule.operation}, answering the original body`,
      error,
    );
    return entry.body;
  }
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
 * It mints a token, or redeems a Log in with PayPal code for one, and writes
 * nothing to the store. A drive-by page cannot reach it either way: Gate 1
 * refuses its Origin, and a code exchange also needs the registered client's
 * secret (lib/emulator/login.ts).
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
 * take no body at real PayPal, and PayPal Emulator's own API client sends none either.
 */
function refuseContentType(req: Request, path: string): Response | null {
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
  return respond(415, {
    name: "UNSUPPORTED_MEDIA_TYPE",
    message:
      "Emulator requests that carry a body must send " +
      "Content-Type: application/json (PayPal's dispute evidence and " +
      "message endpoints also accept multipart/form-data).",
  });
}

/** True for `application/x-www-form-urlencoded`, parameters ignored. */
function isFormContentType(value: string | null): boolean {
  return mediaType(value) === "application/x-www-form-urlencoded";
}

/**
 * The largest multipart body the emulator will read, refused on the declared
 * content length before a byte is parsed. PayPal Emulator keeps no uploads — a
 * document is stored as its name and size — so there is nothing to gain by
 * buffering a large file, and a development tool should not be a place to
 * push megabytes into.
 */
const MULTIPART_MAX_BYTES = 10 * 1024 * 1024;

/** PayPal's 413, for a multipart body past the emulator's cap. */
function refuseOversizeBody(req: Request): Response | null {
  const declared = Number(req.headers.get("content-length"));
  if (!Number.isFinite(declared) || declared <= MULTIPART_MAX_BYTES) {
    return null;
  }
  if (!isMultipartContentType(req.headers.get("content-type"))) return null;
  return respond(413, {
    name: "REQUEST_ENTITY_TOO_LARGE",
    message:
      `The request body exceeds the emulator's ` +
      `${MULTIPART_MAX_BYTES / (1024 * 1024)} MB multipart limit. PayPal Emulator ` +
      "records a document's name and size and stores no file contents.",
  });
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
 * The parsed request: the JSON body every handler reads, whether it is
 * distinct from no body, plus the documents a multipart request carried.
 * `documents` is metadata only: name, size and declared type, because that is
 * all a dispute response shows and all PayPal Emulator has any business keeping.
 *
 * `body` is whatever JSON value the request parsed into. An object is the
 * usual case, a JSON Patch body is an array, and a scalar (`"x"`, `1`,
 * `true`) is handed through too: it is the request DESERIALIZER that
 * refuses one, so the gate answers it in the family's own envelope (see
 * `MistypedBody` in lib/emulator/openapi/schema.ts). `bodyPresent` tells the
 * one route where PayPal distinguishes absent or `null` from `{}`.
 */
interface ParsedRequest {
  body: unknown;
  bodyPresent: boolean;
  documents: DisputeDocument[];
}

/** The request's body, or null when it DECLARED JSON and is not JSON. */
async function readBody(
  req: Request,
  path: string,
): Promise<ParsedRequest | null> {
  if (req.method === "GET" || req.method === "HEAD") {
    return { body: {}, bodyPresent: false, documents: [] };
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
      bodyPresent: true,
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

  if (!isJsonContentType(contentType)) {
    return { body: {}, bodyPresent: false, documents: [] };
  }
  try {
    const text = await req.text();
    const hasJsonText = text.trim().length > 0;
    const parsed: unknown = hasJsonText ? JSON.parse(text) : null;
    // Every route but find-eligible-methods reads no body and `null` as `{}`:
    // sandbox answers both alike on the families measured for #707. The
    // presence bit lets that one handler reproduce its measured exception.
    return { body: parsed ?? {}, bodyPresent: parsed !== null, documents: [] };
  } catch {
    return null;
  }
}

async function readMultipartBody(req: Request): Promise<ParsedRequest> {
  let body: Record<string, unknown> = {};
  let bodyPresent = false;
  const documents: DisputeDocument[] = [];
  try {
    const form = await req.formData();
    for (const [field, value] of form.entries()) {
      // curl's `-F 'input={…};type=application/json'` arrives as a string
      // part; a client that gives it a filename arrives as a file. Both are
      // the same JSON part.
      if (field === "input") {
        bodyPresent = true;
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
  return { body, bodyPresent, documents };
}

/**
 * One emulator answer as an HTTP response. Every answer the route builds
 * leaves through here, so this is where `Paypal-Debug-Id` is stamped.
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
 * shape as the original rather than in JSON, and a replayed error carries
 * the stored body's id in its header too.
 *
 * The header (#852): PayPal returns its correlation id as a response header
 * on API answers generally, not only on errors. Its integration checklist
 * asks for the debug ids of COMPLETED sales and "Are you storing the
 * Paypal-Debug-Id header returned in the API Response?"
 * (https://developer.paypal.com/platforms/integration-checklist), and its
 * Orders troubleshooting table says to quote "the `debug_id` or
 * `correlation_id` from the response header"
 * (https://developer.paypal.com/api/rest/integration/orders-api/troubleshooting/).
 * So the header is the body's `debug_id` where the body has one, which is
 * the id the caller already holds and the server log is keyed by, and a
 * freshly minted one otherwise: a 2xx, a 204, a redirect, a PEM or a PNG.
 */
function respond(
  status: number,
  payload: unknown,
  headers?: Record<string, string>,
): Response {
  const stamped = {
    ...headers,
    "paypal-debug-id": bodyDebugId(payload) ?? debugId(),
  };
  if (status === 204 || (status >= 300 && status < 400)) {
    return new NextResponse(null, { status, headers: stamped });
  }
  if (headers?.["content-type"]) {
    if (payload instanceof Uint8Array) {
      // Narrowing from `unknown` widens the buffer type to ArrayBufferLike;
      // BodyInit wants a view over an ArrayBuffer, which these bytes are.
      const bytes = payload as Uint8Array<ArrayBuffer>;
      return new NextResponse(bytes, { status, headers: stamped });
    }
    if (typeof payload === "string") {
      return new NextResponse(payload, { status, headers: stamped });
    }
  }
  return NextResponse.json(payload, { status, headers: stamped });
}

/**
 * Run the router, and answer a handler that THREW like PayPal would.
 *
 * Without this the throw escapes as Next's HTML error page — the emulator's
 * one rule is "answer like PayPal", and an SDK that gets `<!DOCTYPE` back
 * reports "invalid JSON" from wherever it happened to be, which points at
 * nothing. #180 was exactly that: an unguarded `JSON.parse` on a stored
 * webhook body 500ed in HTML.
 *
 * Deliberately last-resort, not a substitute for handling: the 500 says it is
 * a PayPal Emulator bug and the stack goes to the server log under the debug id the
 * caller can quote.
 */
async function routerAnswer(
  req: Request,
  path: string,
  segments: string[],
  body: unknown,
  bodyPresent: boolean,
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
        bodyPresent,
        // The files a multipart dispute action carried, as metadata.
        documents,
      },
    );
  } catch (error) {
    const failure = serverError(
      "The emulator handler failed to answer, which is a PayPal Emulator bug rather " +
        "than anything wrong with the request. The stack is in PayPal Emulator's " +
        "server log under this debug_id.",
    );
    console.warn(
      "%s",
      `[paypal-emulator] emulator handler threw for ${req.method} /${path} ` +
        `(debug_id ${bodyDebugId(failure.body) ?? "unknown"})`,
      error,
    );
    return failure;
  }
}

async function handle(req: Request): Promise<Response> {
  // Before anything else, and before any body is read: refuse a request from
  // off this machine, then a drive-by. This 403 and the OPTIONS preflight
  // answer below are the local gate every control route shares
  // (lib/request-origin.ts), not PayPal API answers: they are the two exits
  // that skip respond() and carry no Paypal-Debug-Id.
  const forbidden = forbiddenLocalControl(req, "emulator");
  if (forbidden) return forbidden;

  // The emulator writes orders and subscribers into the same tables as synced
  // PayPal data, so serving it while PayPal Emulator shows real data would mix fake
  // records into it. Refuse with a clear pointer instead. The sandbox
  // snapshot (#292) is not offline either, so the same fence keeps emulator
  // records out of the snapshot's file; only the sentence differs, because
  // the way out of a snapshot is its own control.
  if (!(await isOffline())) {
    return respond(409, {
      name: "PAYPAL_EMULATOR_LOCAL_EMULATOR_DISABLED",
      message: sandboxSnapshotActive()
        ? snapshotRefusal("The local emulator")
        : "PayPal Emulator is showing real PayPal data, so the emulator is disabled " +
          "to keep sample records out of it. Point your app at PayPal's " +
          "sandbox (see the Connect tab), or load sample data in PayPal Emulator's " +
          "settings to switch back to offline mode.",
    });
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

  // Idempotent replay and concurrency — before executing anything, but never
  // before the bearer check: a replay is still an API call, and PayPal
  // authenticates every one of them.
  const unauthenticated = emulatorAuthFailure(path, req.headers);
  const requestId = req.headers.get("paypal-request-id");
  const idempotent = !!requestId && IDEMPOTENT_METHODS.has(req.method);
  // Null unless this is an authenticated idempotent request; that keeps the
  // reservation and the cache off the unauthenticated path, whose 401 is
  // deliberately never replayed.
  const key =
    idempotent && !unauthenticated && requestId
      ? idempotencyKey(req.method, path, requestId)
      : null;

  // The Prefer header shapes a replay as it shapes a first answer (see
  // replayResponse), so it is read here as well as in the router. A header
  // the router would refuse is refused before the request id is looked up:
  // sandbox refuses it ahead of everything else it reads, and answering it
  // here also keeps that 400 out of the cache, where it would replace the
  // answer the id already holds. Whether sandbox refuses a malformed header
  // on a replay at all is not measured. Unauthenticated, the router's 401
  // comes first, as it does for every other request.
  const preferred = unauthenticated
    ? null
    : requestPreference(
        findOperation(req.method, segments)?.id ?? null,
        req.headers,
      );
  if (preferred && "refusal" in preferred) {
    return respond(preferred.refusal.status, preferred.refusal.body);
  }

  // Wait out a duplicate that is already running, then reserve. Looping is
  // what makes three concurrent duplicates behave like two: when the first
  // attempt ends in something that is not replayed, EVERY waiter wakes at
  // once, and a waiter that reserved straight away would start a second
  // execution beside the one another waiter just started. Looking again after
  // waking costs nothing and leaves exactly one attempt running at a time.
  let settleReservation:
    ((result: EmulatorResponse | null) => void) | undefined;
  let reservation: InflightReservation | undefined;
  if (key) {
    // What a replay of THIS operation answers: status, body and window.
    const rule = replayRuleFor(req.method, segments);
    for (;;) {
      const cached = cachedReplay(key, rule);
      if (cached) return replayResponse(cached, rule, preferred, segments);

      const pending = inflightReservations().get(key);
      if (!pending) break;
      // null means that attempt produced nothing replayable: a 429/5xx/401, a
      // body that would not parse, or a throw. Re-execute in that case, which
      // is the honest answer and the same one a sequential retry gets. Either
      // way this caller ends with a real HTTP response rather than inheriting
      // a confusing stack or hanging.
      const settled = await pending;
      if (settled) return replayResponse(settled, rule, preferred, segments);
    }

    // Nothing in flight, and no await between that check and this line: a
    // concurrent duplicate arriving while the body is read and the handler
    // runs finds this promise instead of executing a second time.
    reservation = new Promise<EmulatorResponse | null>((resolve) => {
      settleReservation = resolve;
    });
    inflightReservations().set(key, reservation);
  }

  try {
    const parsed = await readBody(req, path);
    // PayPal answers a body it cannot parse with 400 INVALID_REQUEST /
    // MALFORMED_REQUEST_JSON. The emulator used to read one as `{}` and then
    // report every required field as missing, which turns a one-character
    // client bug into a schema hunt.
    if (parsed === null) {
      const malformed = validationFailure(
        invalid(
          "MALFORMED_REQUEST_JSON",
          undefined,
          "The request JSON is not well formed.",
        ),
      ).body;
      // Unparseable input creates nothing and is not cached, so a concurrent
      // duplicate must re-execute rather than be handed this 400: a
      // sequential duplicate of the same request re-executes too, and the two
      // have to agree. null says exactly that. A scalar body parses, so its
      // 400 comes from the router below and is cached like any other (#707).
      settleReservation?.(null);
      return respond(400, malformed);
    }
    const {
      status,
      body: payload,
      headers,
    } = await routerAnswer(
      req,
      path,
      segments,
      parsed.body,
      parsed.bodyPresent,
      parsed.documents,
    );

    // Hand the result to a waiting duplicate before shaping our own reply, so
    // it answers from exactly what we produced. Only an outcome the cache
    // would keep is replayable: anything else settles null, and the waiter
    // re-executes as a sequential retry would.
    settleReservation?.(
      isReplayableStatus(status)
        ? headers
          ? { status, body: payload, headers }
          : { status, body: payload }
        : null,
    );

    // Cache definitive outcomes (2xx and business 4xx) for replay. 429/5xx are
    // transient — a retry with the same id must re-execute — and so is a 401:
    // the retry an SDK makes after refreshing its token carries the SAME
    // request id, and must not be answered with the cached refusal.
    if (key && isReplayableStatus(status)) {
      const cache = idempotencyCache();
      cache.set(key, {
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
  } finally {
    // Settle before releasing, and settle unconditionally. Every path above
    // already settles, and a resolve after the first is a no-op, so this one
    // line is what guarantees no waiter is left on a promise nobody resolves.
    // It is not theoretical: readBody's form branch reads the body OUTSIDE a
    // try (the JSON and multipart branches answer a broken stream with a 400),
    // so a token exchange whose stream errors throws straight past here. Any
    // unforeseen throw is covered the same way. null rather than a rejection,
    // so a reservation with no waiter cannot surface as an unhandled
    // rejection.
    settleReservation?.(null);
    // The reservation lives only while the request is in flight. Dropping it
    // as each request settles keeps the map bounded by the number of requests
    // running right now, and leaves nothing behind for a non-replayable
    // outcome (429/5xx/401) or a throw, so the retry re-executes.
    //
    // Drop OUR entry and only ours. Today the check is always true: settling
    // and releasing happen in one synchronous block, so a woken waiter cannot
    // have reserved the key before this line runs. It is a guard against an
    // await appearing between the two, which would let this delete strip a
    // successor's reservation and put two callers on one key.
    if (key && inflightReservations().get(key) === reservation) {
      inflightReservations().delete(key);
    }
  }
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
/**
 * The Host gate only: the bare, CORS-free 204 is what fails a cross-origin
 * page's preflight, so a loopback Origin check here would refuse nothing that
 * answer does not already stop.
 */
export function OPTIONS(req: Request): Response {
  return (
    forbiddenTunnel(req, "emulator") ?? new NextResponse(null, { status: 204 })
  );
}
