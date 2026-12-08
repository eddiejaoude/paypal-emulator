import "server-only";

import { addApiLog } from "@/lib/api-log-store";
import { type CallOrigin, currentCallOrigin } from "@/lib/call-origin";
import {
  BASE36_CHARS,
  randomId,
  type EmulatorResponse,
} from "@/lib/emulator/wire";
import { eventBus, emitTransfer, REFRESH_UI } from "@/lib/event-bus";
import { apiHealthSamples } from "@/lib/health-history";
import { recordHealthSamples } from "@/lib/health-history-store";
import { nowIso } from "@/lib/now";
import { paypalDebugId } from "@/lib/paypal-errors";
import type { CredentialKind } from "@/lib/setup-credentials";
import {
  FORWARD_REQUEST_HEADERS,
  type PayPalEmulatorOrigin,
  recordedResponseHeaders,
} from "@/lib/proxy-headers";
import {
  maskHeaderValue,
  readAuthAssertion,
  redactForStorage,
  redactUserAgent,
  TRUNCATED_SUFFIX,
} from "@/lib/redact";
import {
  extractResourceRefs,
  type ResourceRef,
} from "@/lib/request-correlation";

/**
 * The one way a call is written to the API Requests page.
 *
 * Three writers share it. The recording proxy (app/api/paypal/[...path]) for
 * the developer's app and every PayPal Emulator sender that dials it, and the
 * two chokepoints a write PayPal Emulator sends itself passes through without
 * the proxy (#1239): `paypalRequest` (lib/paypal-http.ts), and the in-process
 * handler calls the dashboard actions and the MCP `create_invoice` tool wrap
 * in `recordedEmulatorCall` below. One recorder, so a row is redacted,
 * correlated, truncated and announced the same way whoever sent the call.
 *
 * Recording is an observation of the call, so it must never be what breaks
 * it: `recordApiCall` never throws.
 */

/** The longest request body a row keeps; the rest is cut with TRUNCATED_SUFFIX. */
export const MAX_REQUEST_BODY_STORED = 10_000;
/** The longest response body a row keeps; the rest is cut with TRUNCATED_SUFFIX. */
export const MAX_RESPONSE_BODY_STORED = 20_000;

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}${TRUNCATED_SUFFIX}` : text;
}

/** A fresh API Requests row id, in the proxy's `req-<ms>-<random>` format. */
export function newApiLogId(): string {
  return `req-${Date.now()}-${randomId(6, BASE36_CHARS)}`;
}

/** The media type alone: "application/json; charset=utf-8" → "application/json". */
export function mediaType(contentType: string | null | undefined): string {
  return (contentType?.split(";")[0] ?? "").trim().toLowerCase();
}

/**
 * The body as the log should hold it. Text is decoded; anything else is
 * described, because a PNG forced through a UTF-8 decoder is neither
 * readable nor recoverable — and the bytes the target got were fine.
 */
export function bodyForLog(
  bytes: Uint8Array,
  contentType: string | null | undefined,
): string {
  if (bytes.byteLength === 0) return "";
  const type = mediaType(contentType);
  const textual =
    type === "application/json" ||
    type === "application/x-www-form-urlencoded" ||
    type.endsWith("+json") ||
    type.startsWith("text/");
  if (textual) return new TextDecoder().decode(bytes);
  return `<binary ${type || "unknown type"}, ${bytes.byteLength} bytes>`;
}

/**
 * PayPal's debug id for a recorded answer: `paypalDebugId` in
 * lib/paypal-errors.ts, the one home of the header-then-body rule, over the
 * raw text the row stores. This adds only the parse, and skips it when the
 * header is present, since the rule reads the header first.
 */
export function debugIdFrom(
  header: string | null | undefined,
  responseBody: string,
): string | undefined {
  let parsed: unknown = null;
  if (!header) {
    try {
      parsed = JSON.parse(responseBody);
    } catch {
      // Not JSON (empty, HTML, a binary placeholder): no debug id to read.
      return undefined;
    }
  }
  return (
    paypalDebugId(header ? { "paypal-debug-id": header } : {}, parsed) ??
    undefined
  );
}

/**
 * The request headers a row keeps: the ones the proxy forwards
 * (FORWARD_REQUEST_HEADERS), under their lowercase names, with the
 * Authorization value masked (`Bearer ••••••••`). `get` looks a name up the
 * way the writer holds its headers: a Request's `Headers`, or the object
 * `paypalRequest` built.
 */
export function recordedRequestHeaders(
  get: (name: string) => string | null | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = get(name);
    if (value) out[name] = maskHeaderValue(name, value);
  }
  return out;
}

/** One call as a writer hands it over, before redaction and truncation. */
export interface ApiCallRecord {
  id: string;
  method: string;
  /** Leading slash, query string included: "/v2/checkout/orders?page=1". */
  path: string;
  status: number;
  durationMs: number;
  /** Where the call went: emulator | sandbox | cassette. */
  target: string;
  debugId?: string;
  /** The PayPal-Request-Id the caller sent, trimmed; absent when none was. */
  requestId?: string;
  sessionId?: string;
  scenarioId?: string;
  /** Which part of PayPal Emulator sent it; absent for the developer's app. */
  origin?: PayPalEmulatorOrigin;
  /**
   * The target's own round trip, set only where one was made and answered.
   * The latency the health history's percentiles read (#353).
   */
  targetMs?: number;
  /** Request headers, credential values already masked. */
  requestHeaders: Record<string, string>;
  /** The answer's headers; filtered to RECORDED_RESPONSE_HEADERS here. */
  responseHeaders: Record<string, string>;
  requestBody: string;
  responseBody: string;
  /**
   * The raw `User-Agent` and `PayPal-Auth-Assertion` header values the caller
   * sent (#1243). Raw on the way in, because this is where they are turned
   * into what may be stored: the agent masked and cut, the assertion reduced
   * to its named claims. The token never reaches the row.
   */
  userAgentHeader?: string;
  authAssertionHeader?: string;
  /**
   * The client id class of the developer's own token exchange (#1192), only
   * ever set by the proxy (developerCredentialKind in its route).
   */
  credentialKind?: CredentialKind;
}

/**
 * Write one call to the API Requests page: redact both bodies, read the
 * resource ids off the WHOLE redacted answer, truncate for storage, write the
 * row, add a health sample when the developer's app sent it, and nudge the
 * UI. Returns the ids it found, for a writer with more to do with them (the
 * proxy's recording focus stamp).
 */
export async function recordApiCall(
  call: ApiCallRecord,
): Promise<{ resourceRefs: ResourceRef[] }> {
  const redacted = redactForStorage({
    path: call.path,
    requestBody: call.requestBody,
    responseBody: call.responseBody,
  });
  // Extracted from the WHOLE redacted answer, before the storage truncation
  // below. A Transaction Search page runs to tens of kilobytes and the stored
  // copy stops mid-string, so JSON.parse of it fails and the ids in it are
  // lost rather than partly kept (found in review).
  const resourceRefs = extractResourceRefs({
    path: call.path,
    responseBody: redacted.responseBody,
  });
  const createdAt = nowIso();
  // The copy the log stores, and the copy the health history classifies:
  // the same string, so a call's counted class and the class a later read of
  // its row gives can never disagree.
  const storedResponseBody = truncate(
    redacted.responseBody,
    MAX_RESPONSE_BODY_STORED,
  );
  await addApiLog({
    id: call.id,
    method: call.method,
    path: call.path,
    status: call.status,
    durationMs: call.durationMs,
    target: call.target,
    debugId: call.debugId,
    // The caller's own idempotency key, stored in a column of its own so
    // "which calls carried this id" is an indexed lookup rather than a LIKE
    // over the stored header blob. Absent rather than a placeholder (issue
    // #283 item 14).
    requestId: call.requestId,
    // Spread rather than written as `undefined`, so a call recorded with no
    // recording open stores NULL: the absence is the answer (#444).
    ...(call.sessionId ? { sessionId: call.sessionId } : {}),
    ...(call.scenarioId ? { scenarioId: call.scenarioId } : {}),
    ...(call.origin ? { origin: call.origin } : {}),
    ...(call.credentialKind ? { credentialKind: call.credentialKind } : {}),
    ...(call.userAgentHeader
      ? { userAgent: redactUserAgent(call.userAgentHeader) }
      : {}),
    ...(call.authAssertionHeader === undefined
      ? {}
      : { authAssertion: readAuthAssertion(call.authAssertionHeader) }),
    requestHeaders: call.requestHeaders,
    responseHeaders: recordedResponseHeaders(call.responseHeaders),
    requestBody: truncate(redacted.requestBody, MAX_REQUEST_BODY_STORED),
    responseBody: storedResponseBody,
    resourceRefs,
    createdAt,
  }).catch(() => undefined);
  // The health history counts what the developer's app did through the proxy
  // (#353), so a call PayPal Emulator sent itself adds no sample, the same
  // way its credential test never does (#1052). The row above is still
  // written: the call happened and the log is where it is inspected.
  if (!call.origin) {
    await recordHealthSamples(
      apiHealthSamples({
        at: createdAt,
        status: call.status,
        responseBody: storedResponseBody,
        ...(call.targetMs === undefined ? {} : { targetMs: call.targetMs }),
      }),
    );
  }
  return { resourceRefs };
}

/**
 * Announce a recorded call: the generic refresh frame, and its typed half
 * (#523), which says WHAT moved so a listener can paint the transfer rather
 * than re-read to find it. Separate from recordApiCall because the proxy
 * does its own writes (the observed order, the focus stamp) between the two.
 */
export function announceApiCall(status: number): void {
  eventBus.emit(REFRESH_UI);
  emitTransfer({
    kind: "api-request",
    direction: "outbound",
    outcome: status >= 200 && status < 400 ? "ok" : "failed",
  });
}

/**
 * Announce a call PayPal Emulator sent itself, through paypalRequest or an
 * in-process handler (#1239). An MCP tool's call is announced like a proxied
 * one: no tab acted, so the broadcast is the only way an open page learns of
 * it. A dashboard action's is not. The action already re-renders the tab
 * that clicked through its own revalidation, and per-row mutations
 * deliberately do not broadcast (`refreshDashboard` in app/actions/result.ts,
 * #24), so the row would cost that tab a second render for nothing.
 */
export function announceSentCall(origin: CallOrigin, status: number): void {
  if (origin === "mcp") announceApiCall(status);
}

/** An emulator handler's answer body as the log holds it. */
function emulatorBodyForLog(response: EmulatorResponse): string {
  const { body } = response;
  if (body === undefined || body === null) return "";
  if (body instanceof Uint8Array) {
    return bodyForLog(body, response.headers?.["content-type"]);
  }
  if (typeof body === "string") return body;
  return JSON.stringify(body);
}

/**
 * The headers /api/mock would answer this handler response with: the
 * handler's own, plus the JSON content type `NextResponse.json` adds to every
 * answer that has a body and declared none (`respond` in
 * app/api/mock/[...path]/route.ts).
 */
function emulatorResponseHeaders(
  response: EmulatorResponse,
): Record<string, string> {
  const headers = { ...response.headers };
  const bodiless =
    response.status === 204 ||
    (response.status >= 300 && response.status < 400);
  if (!bodiless && !headers["content-type"]) {
    headers["content-type"] = "application/json";
  }
  return headers;
}

/**
 * Run one in-process emulator handler call and record it as the HTTP route it
 * stands in for would have been (#1239): `target: "emulator"`, the origin
 * lib/call-origin.ts answers, no request headers (nothing was sent over the
 * wire), the body as JSON, and the handler's answer as it gave it.
 *
 * Wraps the CALL SITE, never handleEmulatorRequest itself: /api/mock calls
 * that too, and a call reaching it through the proxy is already recorded
 * there once.
 *
 * A handler that throws is recorded as status 0 with its message, and the
 * error is rethrown untouched, so the action's own handling is unchanged.
 */
export async function recordedEmulatorCall(
  call: { method: string; path: string; body?: unknown },
  run: () => Promise<EmulatorResponse>,
): Promise<EmulatorResponse> {
  const id = newApiLogId();
  const origin = currentCallOrigin();
  const requestBody = call.body === undefined ? "" : JSON.stringify(call.body);
  const start = Date.now();
  let response: EmulatorResponse;
  try {
    response = await run();
  } catch (error) {
    await recordApiCall({
      id,
      method: call.method,
      path: call.path,
      status: 0,
      durationMs: Date.now() - start,
      target: "emulator",
      origin,
      requestHeaders: {},
      responseHeaders: {},
      requestBody,
      responseBody: error instanceof Error ? error.message : String(error),
    });
    announceSentCall(origin, 0);
    throw error;
  }
  const durationMs = Date.now() - start;
  const responseBody = emulatorBodyForLog(response);
  await recordApiCall({
    id,
    method: call.method,
    path: call.path,
    status: response.status,
    durationMs,
    target: "emulator",
    debugId: debugIdFrom(response.headers?.["paypal-debug-id"], responseBody),
    origin,
    requestHeaders: {},
    responseHeaders: emulatorResponseHeaders(response),
    requestBody,
    responseBody,
  });
  announceSentCall(origin, response.status);
  return response;
}
