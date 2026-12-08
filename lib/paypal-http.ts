/**
 * Shared PayPal HTTP client — every request to the PayPal API (or the local
 * emulator) goes through paypalRequest().
 *
 * What it guarantees, so individual callers don't have to:
 *   • a per-attempt timeout (PayPal occasionally black-holes requests)
 *   • safe handling of JSON, empty (202/204), and non-JSON bodies
 *   • one normalized error shape (PayPalApiError) with PayPal's debug id
 *   • retries for transient 5xx / network failures, and for a 429 whose
 *     Retry-After fits the retry budget — honoured in full, never shortened
 *   • one re-authentication: a 401 on a bearer call re-exchanges the
 *     credential pair that issued the refused token and replays the request
 *     once with the fresh one
 *   • idempotency: POSTs always carry a PayPal-Request-Id, generated once and
 *     reused across retries, so a retried create can never double-create on
 *     an API that declares the header. Webhooks v1 declares none
 *     (lib/emulator/idempotent-replay.ts, NO_HEADER_WEBHOOKS), so the key
 *     dedupes nothing there, and its side-effecting POSTs pass `retries: 0`
 *     (createPayPalWebhookEndpoint, simulatePayPalWebhook in
 *     lib/paypal-api.ts, #860)
 *   • one base: the URL is built from getApiBase() and refused unless it
 *     resolves inside that base, and a redirect is an error rather than a hop
 *   • no call at all in the sandbox snapshot (#292): the refusal is thrown
 *     before a URL is built, so nothing the snapshot shows can be refreshed,
 *     re-verified or written back behind the developer's back
 *   • every write on the API Requests page, once per call (#1239): the
 *     final outcome, marked with the part of PayPal Emulator that sent it
 *     (`mcp` or `dashboard`, lib/call-origin.ts), so it is never counted as
 *     the developer's app. Reads and the token exchange are not recorded.
 */

import "server-only";

import { randomUUID } from "node:crypto";
import {
  announceSentCall,
  newApiLogId,
  recordApiCall,
  recordedRequestHeaders,
} from "@/lib/api-log-record";
import { currentCallOrigin } from "@/lib/call-origin";
import { CHAOS_MAX_LATENCY_MS } from "@/lib/chaos";
import { getApiBase, isOffline } from "@/lib/env";
import { snapshotRefusal } from "@/lib/mode-copy";
import { isPayPalSideStatus, paypalDebugId } from "@/lib/paypal-errors";
import { sandboxSnapshotActive } from "@/lib/state-store";
import { sleep } from "@/lib/sleep";

export type PayPalHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Why a call failed with no HTTP status. `status` being null says only "no
 * response"; the three ways that happens want three different answers from a
 * caller, and they are already told apart at the throw site
 * (paypalRequest's catch), so the distinction is recorded here rather than
 * left to be re-derived by matching the message:
 *
 *   • "network"  — the fetch itself failed (DNS, connection refused, reset).
 *   • "timeout"  — the per-attempt deadline fired (AbortError).
 *   • "redirect" — the redirect fence #274 made loud: something other than
 *                  PayPal is answering for the configured base. NOT a blip,
 *                  and never to be reported as an unreachable origin.
 *
 * `null` for a status-bearing error, where the status is the answer.
 */
export type PayPalErrorReason = "network" | "timeout" | "redirect" | null;

/** Normalized error for any failed PayPal API call. */
export class PayPalApiError extends Error {
  /** HTTP status, or null for network/timeout failures. */
  readonly status: number | null;
  /** Parsed JSON error body when PayPal sent one, otherwise the raw text. */
  readonly body: unknown;
  readonly method: PayPalHttpMethod;
  readonly path: string;
  /**
   * PayPal's correlation id, for support tickets: the paypal-debug-id
   * header, or the error body's debug_id when the header is missing
   * (paypalDebugId). Null when neither carries one.
   */
  readonly debugId: string | null;
  /**
   * The Retry-After the response carried, in ms — null when there was none.
   * Callers that poll on their own schedule (lib/poller.ts) need to see it:
   * a delay longer than MAX_RETRY_DELAY_MS is never retried here, so the
   * rate limit has to be respected one level up.
   */
  readonly retryAfterMs: number | null;
  /**
   * Why a null-status call failed, told apart at the throw site. `null` for a
   * status-bearing error. Lets a caller distinguish an unreachable origin
   * (network, timeout) from the redirect fence, which must never be reported
   * as one. See {@link PayPalErrorReason}.
   */
  readonly reason: PayPalErrorReason;

  constructor(
    args: {
      method: PayPalHttpMethod;
      path: string;
      body: unknown;
      debugId: string | null;
      retryAfterMs?: number | null;
      detail?: string;
    } &
      // The domain modelled so the wrong state cannot be typed: a null-status
      // failure MUST name why (network | timeout | redirect), and a
      // status-bearing one cannot carry a reason at all. The next null-status
      // throw cannot forget it, and none can land as `reason: null` by mistake.
      (
        | { status: number; reason?: never }
        | { status: null; reason: Exclude<PayPalErrorReason, null> }
      ),
  ) {
    const summary =
      args.detail ??
      (typeof args.body === "string"
        ? args.body
        : args.body
          ? JSON.stringify(args.body)
          : "");
    super(
      `PayPal ${args.method} ${args.path} failed ` +
        `(${args.status ?? "network"})${summary ? `: ${summary}` : ""}` +
        (args.debugId ? ` [debug id: ${args.debugId}]` : ""),
    );
    this.name = "PayPalApiError";
    this.status = args.status;
    this.body = args.body;
    this.method = args.method;
    this.path = args.path;
    this.debugId = args.debugId;
    this.retryAfterMs = args.retryAfterMs ?? null;
    this.reason = args.reason ?? null;
  }

  /** The error body as a display string (raw text or serialized JSON). */
  rawBody(): string {
    if (typeof this.body === "string") return this.body;
    return this.body ? JSON.stringify(this.body) : "";
  }
}

/**
 * Whether `err` is PayPal not answering (network, timeout) or answering with
 * a 5xx: a failure the developer cannot fix from their side, so a surface
 * reporting it links PayPal's sandbox status page (#1033). The redirect
 * fence is not one: it names something other than PayPal answering for the
 * configured base, which the status page cannot explain. Anything that is
 * not a PayPalApiError (a refusal PayPal Emulator already translated into its own
 * sentence, such as the Transaction Search 403) is not one either.
 */
export function isPayPalSideFailure(err: unknown): boolean {
  if (!(err instanceof PayPalApiError)) return false;
  if (err.status === null) return err.reason !== "redirect";
  return isPayPalSideStatus(err.status);
}

/**
 * Log a refusal PayPal Emulator has translated into its own sentence, and return the
 * sentence that points the reader at the log line.
 *
 * Two audiences (#826): the copy gets what happened and what to do next,
 * never PayPal's JSON or its error codes, and the terminal gets the detail
 * (method, path, status, PayPal's body and debug id, all in `err.message`).
 * The short reference is what joins the two, so a developer who wants
 * PayPal's own words can find the one line that carries them. `what` names
 * the refusal in the log, in the words of the sentence the reader got. The
 * line uses the `[paypal-emulator]` prefix and `console.error` every other
 * sentence-for-the-reader, detail-for-the-log site uses
 * (app/actions/result.ts), so one grep of the terminal finds them all.
 */
export function logRefusal(err: PayPalApiError, what: string): string {
  const reference = randomUUID().slice(0, 8);
  console.error(
    `[paypal-emulator] reference ${reference}: ${what}. ${err.message}`,
  );
  return `PayPal's full answer is in the terminal running PayPal Emulator, under reference ${reference}.`;
}

export interface PayPalResponse<T> {
  status: number;
  /** Parsed JSON body, or {} when the response had no body (202/204). */
  data: T;
  rawText: string;
  debugId: string | null;
}

export interface PayPalRequestInit {
  method?: PayPalHttpMethod;
  /** Bearer token for authenticated calls. */
  token?: string;
  /** base64(client_id:secret) — only the OAuth token exchange uses this. */
  basicAuth?: string;
  /** JSON payload, serialized automatically. */
  jsonBody?: unknown;
  /**
   * Pre-serialized JSON payload, sent verbatim with
   * `Content-Type: application/json`. For requests whose bytes must survive
   * unchanged — splicing a received webhook body into a verification call,
   * where re-serialising from a parsed object would reorder keys and rewrite
   * number and unicode escapes that the signature covers. Ignored when
   * `jsonBody` is also given.
   */
  rawJsonBody?: string;
  /** Pre-encoded application/x-www-form-urlencoded payload (OAuth). */
  formBody?: string;
  headers?: Record<string, string>;
  /** Per-attempt timeout. Default 15s. */
  timeoutMs?: number;
  /** Error statuses to return normally instead of throwing (e.g. 404). */
  allowStatuses?: number[];
  /**
   * Idempotency key sent as PayPal-Request-Id. Auto-generated for POSTs when
   * omitted; pass one explicitly to dedupe across separate calls.
   */
  requestId?: string;
  /**
   * Extra retry attempts for 429/transient failures. Default 2. A POST is
   * only safe to retry when its API dedupes on PayPal-Request-Id; pass 0 for
   * one that does not (Webhooks v1), where a retry of an attempt that reached
   * PayPal acts twice.
   */
  retries?: number;
  /**
   * Whether a 401 on a bearer-authenticated call may be retried once with a
   * freshly-exchanged token. Default true; the retry itself passes false, so
   * a PayPal that answers 401 to a brand-new token can never loop.
   */
  retryOn401?: boolean;
  /**
   * Runtime shape check for the parsed success body. Return a description of
   * what's wrong, or null when the payload is usable. Failures throw a
   * PayPalApiError so callers never propagate a half-shaped object.
   */
  validate?: (data: unknown) => string | null;
  /**
   * Absolute API base for this one request, instead of the current mode's
   * (`getApiBase()`). Credential proof and named-profile comparison/sync use
   * this to reach PayPal sandbox independently of the active dashboard target.
   * Callers may only supply bases already resolved by PayPal Emulator's environment
   * fence; `apiRequestUrl` still enforces that every path remains inside it.
   */
  baseUrl?: string;
  /**
   * `false` keeps a write off the API Requests page (#1239). Only for a call
   * nobody sent from the dashboard or an MCP tool: the signature check of an
   * inbound webhook delivery, whose result is already on the webhook event.
   */
  record?: false;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * The recording proxy's target deadline. The 30-second floor covers PayPal,
 * while {@link CHAOS_MAX_LATENCY_MS} prevents the emulator's maximum injected
 * latency from outgrowing it. The Server Actions derive their outer deadline
 * from this value so the proxy's own refusal wins.
 */
export const UPSTREAM_TIMEOUT_MS = Math.max(30_000, CHAOS_MAX_LATENCY_MS);
const DEFAULT_RETRIES = 2;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRY_DELAY_MS = 5_000;

/**
 * The OAuth exchange. Named so the 401 re-authentication below can skip it:
 * a 401 FROM the token endpoint means the credentials are wrong, and asking
 * for another token with the same pair would only earn a second 401.
 */
const TOKEN_PATH = "/v1/oauth2/token";

/** The response's Retry-After in ms, when it carried a usable one. */
function retryAfterMs(res: Response | null): number | null {
  const seconds = Number(res?.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

/**
 * Join the configured API base and a request path so the request can never
 * leave that base — neither its host nor the path prefix it was configured
 * with.
 *
 * Plain concatenation did not guarantee that. `nextWebhookEventsPage`
 * (lib/paypal-api.ts) passes on the path of a PayPal-supplied
 * `links[rel="next"]` href, and for a NON-SPECIAL scheme the WHATWG parser
 * leaves a pathname with no leading slash: `mailto:evil.example/v1/x` parses
 * to pathname `evil.example/v1/x`, and `${base}${path}` turned that into a
 * request to `https://api-m.sandbox.paypal.comevil.example/v1/x` — a
 * subdomain of `comevil.example`, which anyone can register and get a
 * certificate for — carrying the sandbox `Authorization: Bearer` header, once
 * per page for up to 20 pagination pages.
 *
 * So the joined string is PARSED and measured against the base: same origin,
 * and still under the base's own pathname. The check is unconditional, which
 * is the point — it makes "the base cannot be escaped" a property of the
 * transport rather than a convention every caller has to remember. That
 * catches the rest of the family too: a userinfo `@host`, a scheme-relative
 * `//host`, an authority the parser rejects outright, and — because the
 * offline base carries a path (`http://127.0.0.1:2999/api/mock`) — a `../`
 * that the parser normalises away, which would have left the emulator behind
 * and hit PayPal Emulator's own routes on loopback instead.
 */
function apiRequestUrl(base: string, path: string): string {
  const baseUrl = new URL(base);
  // Compared on a SEGMENT boundary, not as a raw string prefix: with the
  // emulator base `/api/mock`, a pathname of `/api/mockevil.example/v1/x`
  // (the non-special-scheme case above) shares the prefix while naming a
  // different resource entirely.
  const basePrefix = baseUrl.pathname.endsWith("/")
    ? baseUrl.pathname
    : `${baseUrl.pathname}/`;
  let joined: URL | null = null;
  try {
    joined = new URL(`${base}${path}`);
  } catch {
    // Same refusal as an escaped base below: an authority the parser rejects
    // is no more dialable than one naming somebody else.
  }
  if (
    !joined ||
    joined.origin !== baseUrl.origin ||
    (joined.pathname !== baseUrl.pathname &&
      !joined.pathname.startsWith(basePrefix))
  ) {
    throw new Error(
      `Refusing a PayPal request to "${path}": it does not resolve inside ` +
        `the configured PayPal API base (${base}).`,
    );
  }
  return joined.href;
}

/**
 * The message undici puts on the `cause` of a fetch that refused a redirect.
 *
 * With `redirect: "error"` undici answers a 3xx with
 * `makeNetworkError('unexpected redirect')`
 * (undici/lib/web/fetch/index.js), and a network error reaches the caller as
 * a bare `TypeError: fetch failed` — the reason survives only on `cause`.
 * Confirmed against the undici Node 22 bundles by driving a real loopback
 * 307, not assumed from the source string.
 */
const REFUSED_REDIRECT_MESSAGE = "unexpected redirect";

/**
 * Did this fetch failure come from the redirect fence rather than the network?
 *
 * Both fetches that can reach the configured PayPal base set
 * `redirect: "error"` — paypalRequest below and the recording proxy
 * (app/api/paypal/[...path]/route.ts) — and both used to report the refusal
 * as "fetch failed", which is also what a DNS failure says. A guard whose
 * failure is indistinguishable from a flaky network is not the loud failure
 * it exists to be, so the two share this predicate rather than each reading
 * `cause` its own way.
 *
 * The thrown error is checked as well as its `cause`: a runtime that names
 * the refusal on the error itself still reads as a redirect instead of
 * falling through to the transient path.
 */
export function isUnexpectedRedirect(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.message === REFUSED_REDIRECT_MESSAGE ||
    (err.cause instanceof Error &&
      err.cause.message === REFUSED_REDIRECT_MESSAGE)
  );
}

/**
 * A blown AbortSignal.timeout. Node surfaces it as a TimeoutError directly on
 * some versions and wrapped as fetch's `cause` on others, so check both.
 */
export function isTimeout(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { name, cause } = err as { name?: string; cause?: unknown };
  if (name === "TimeoutError") return true;
  return (
    typeof cause === "object" &&
    cause !== null &&
    (cause as { name?: string }).name === "TimeoutError"
  );
}

/**
 * Exponential backoff for one attempt, capped at MAX_RETRY_DELAY_MS.
 *
 * The cap belongs to THIS schedule only. A Retry-After PayPal sent is an
 * instruction, not a suggestion to be shortened: it is either honoured in
 * full (when it fits the budget) or the request is not retried at all — see
 * the 429 handling below.
 */
function backoffDelayMs(attempt: number): number {
  return Math.min(300 * 2 ** attempt, MAX_RETRY_DELAY_MS);
}

/**
 * Exchange the refused token's own credential pair again after a 401,
 * dropping that pair's cached token first. Never the active profile's pair:
 * a token the caller minted for another profile (the webhook owner's, a
 * named-profile sync's) must be replaced by one for the SAME app, or the
 * replay asks PayPal as somebody else (#837).
 *
 * Imported lazily on purpose: lib/paypal-api.ts owns the token cache and
 * itself calls paypalRequest, so a static import here would be a cycle. Only
 * the 401 path pays for the resolution.
 */
async function reauthenticate(staleToken: string): Promise<string | null> {
  try {
    const { refreshPayPalToken } = await import("@/lib/paypal-api");
    return await refreshPayPalToken(staleToken);
  } catch (err) {
    // PayPal refused the re-exchange: the pair itself is now wrong (a rotated
    // secret, a revoked app). lib/paypal-api.ts has already turned that into
    // the reader's sentence and logged PayPal's answer under the reference it
    // names, so that sentence is the error to surface. Returning null here
    // would rethrow the bearer call's own 401 instead, whose message is
    // PayPal's raw JSON, and leave the logged reference pointing at nothing
    // the reader was shown (#826). A PayPalApiError (the exchange could not
    // reach PayPal, or PayPal failed it for another reason) says nothing
    // about the pair, so the caller's original 401 stays the better answer.
    if (err instanceof Error && !(err instanceof PayPalApiError)) throw err;
    return null;
  }
}

/**
 * What one recorded call sent and was last answered with, filled in by
 * sendPayPalRequest as it goes. The 401 re-authentication hands the same
 * object to its retry, so the row describes the attempt that ended the call.
 */
interface SentRequest {
  /** Whether anything was dispatched; a call refused before that records nothing. */
  dispatched: boolean;
  headers: Record<string, string>;
  body: string;
  /** The last answer received, if any attempt got one. */
  answer: {
    status: number;
    rawText: string;
    debugId: string | null;
    headers: Record<string, string>;
  } | null;
}

/**
 * Whether this call gets a row on the API Requests page (#1239). Writes only:
 * a read is sync, poll and page-load traffic, and recording it would push the
 * developer's own calls out of the 500-row log. Never the token exchange,
 * whose answer is a credential. And never a call that asked not to be, which
 * is the inbound webhook's signature verification: its result is already on
 * the webhook event, and nobody sent it from the dashboard.
 */
function isRecordedCall(
  method: PayPalHttpMethod,
  path: string,
  init: PayPalRequestInit,
): boolean {
  const bare = path.split("?")[0] ?? path;
  return method !== "GET" && bare !== TOKEN_PATH && init.record !== false;
}

/**
 * Perform one PayPal API request with timeout, retries, idempotency, and
 * normalized errors. `path` is the API path incl. query string ("/v2/...").
 *
 * A write is recorded on the API Requests page as ONE row for the call's
 * final outcome (#1239): the retries, the backoff and a 401 re-authentication
 * are inside it, the way a developer reads "the call". The row names the
 * part of PayPal Emulator that sent it (lib/call-origin.ts), so a dashboard
 * action or an MCP tool is never counted as the developer's app. Offline this
 * dials /api/mock, which records nothing, so the call is still one row.
 */
export async function paypalRequest<T = unknown>(
  path: string,
  init: PayPalRequestInit = {},
): Promise<PayPalResponse<T>> {
  const method = init.method ?? "GET";
  // The one network fence the sandbox snapshot needs: every PayPal Emulator-side
  // PayPal call comes through here, `init.baseUrl` included (the save-time
  // credential proof), so refusing here is what makes "no network calls" a
  // property rather than a list of callers that each remembered. Thrown, not
  // returned: callers already turn a throw's message into their own refusal
  // (app/actions/result.ts thrownMessage), and this one names the state.
  // Nothing is sent, so nothing is recorded either.
  if (sandboxSnapshotActive())
    throw new Error(snapshotRefusal("Calling PayPal"));
  if (!isRecordedCall(method, path, init)) {
    return sendPayPalRequest<T>(path, init, null);
  }
  const sent: SentRequest = {
    dispatched: false,
    headers: {},
    body: "",
    answer: null,
  };
  const start = Date.now();
  try {
    const response = await sendPayPalRequest<T>(path, init, sent);
    await recordPayPalCall(path, init, sent, Date.now() - start, {
      status: response.status,
      responseBody: response.rawText,
      debugId: response.debugId,
      responseHeaders: sent.answer?.headers ?? {},
    });
    return response;
  } catch (err) {
    if (sent.dispatched) {
      await recordPayPalCall(
        path,
        init,
        sent,
        Date.now() - start,
        failureOutcome(err, sent),
      );
    }
    throw err;
  }
}

/** The outcome a failed call is recorded with. */
function failureOutcome(
  err: unknown,
  sent: SentRequest,
): {
  status: number;
  responseBody: string;
  debugId: string | null;
  responseHeaders: Record<string, string>;
} {
  if (err instanceof PayPalApiError && err.status !== null) {
    return {
      status: err.status,
      responseBody: err.rawBody(),
      debugId: err.debugId,
      responseHeaders: sent.answer?.headers ?? {},
    };
  }
  // A sentence PayPal Emulator wrote after PayPal answered (a refused
  // re-exchange after a 401): the row keeps what PayPal said.
  if (!(err instanceof PayPalApiError) && sent.answer) {
    return {
      status: sent.answer.status,
      responseBody: sent.answer.rawText,
      debugId: sent.answer.debugId,
      responseHeaders: sent.answer.headers,
    };
  }
  // No answer at all (network, timeout, a refused redirect): status 0 and
  // the message, as the proxy records its own failed forward.
  return {
    status: 0,
    responseBody: err instanceof Error ? err.message : String(err),
    debugId: null,
    responseHeaders: {},
  };
}

/**
 * Write a finished call's row. Never throws: recording observes the call,
 * and must not be what breaks it.
 */
async function recordPayPalCall(
  path: string,
  init: PayPalRequestInit,
  sent: SentRequest,
  durationMs: number,
  outcome: {
    status: number;
    responseBody: string;
    debugId: string | null;
    responseHeaders: Record<string, string>;
  },
): Promise<void> {
  try {
    const lowercase = new Map(
      Object.entries(sent.headers).map(([name, value]) => [
        name.toLowerCase(),
        value,
      ]),
    );
    // The base a per-call `baseUrl` names is always PayPal's sandbox (the
    // credential proof, a named profile's sync); otherwise the mode's target,
    // as the proxy decides it.
    const target =
      init.baseUrl || !(await isOffline()) ? "sandbox" : "emulator";
    const origin = currentCallOrigin();
    await recordApiCall({
      id: newApiLogId(),
      method: init.method ?? "GET",
      path,
      status: outcome.status,
      durationMs,
      target,
      debugId: outcome.debugId ?? undefined,
      requestId: lowercase.get("paypal-request-id"),
      // No session and no scenario: an open recording must not claim a call
      // PayPal Emulator sent itself (#1126 is about the proxy-side case).
      origin,
      requestHeaders: recordedRequestHeaders((name) => lowercase.get(name)),
      responseHeaders: outcome.responseHeaders,
      requestBody: sent.body,
      responseBody: outcome.responseBody,
    });
    announceSentCall(origin, outcome.status);
  } catch (error) {
    console.warn(
      "%s",
      `[paypal-emulator] could not record ${init.method ?? "GET"} ${path} on the API Requests page.`,
      error,
    );
  }
}

/**
 * The call itself: build the request once, then dial it with the timeout,
 * retry and re-authentication rules above. `sent`, when given, is filled in
 * for the call's row.
 */
async function sendPayPalRequest<T>(
  path: string,
  init: PayPalRequestInit,
  sent: SentRequest | null,
): Promise<PayPalResponse<T>> {
  const method = init.method ?? "GET";
  const timeoutMs = init.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retries = init.retries ?? DEFAULT_RETRIES;
  /** Path without its query string — matched against TOKEN_PATH below. */
  const bareTargetPath = path.split("?")[0] ?? path;

  const headers: Record<string, string> = { ...init.headers };
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  if (init.basicAuth) headers.Authorization = `Basic ${init.basicAuth}`;

  let body: string | undefined;
  if (init.jsonBody !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.jsonBody);
  } else if (init.rawJsonBody !== undefined) {
    headers["Content-Type"] = "application/json";
    body = init.rawJsonBody;
  } else if (init.formBody !== undefined) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = init.formBody;
  }

  // Generated once, BEFORE the first attempt, so every retry replays the same
  // idempotency key — PayPal then returns the original result instead of
  // creating a second resource.
  if (method === "POST") {
    headers["PayPal-Request-Id"] = init.requestId ?? randomUUID();
  } else if (init.requestId) {
    headers["PayPal-Request-Id"] = init.requestId;
  }

  const base = init.baseUrl ?? (await getApiBase());
  const url = apiRequestUrl(base, path);

  if (sent) {
    sent.dispatched = true;
    sent.headers = headers;
    sent.body = body ?? "";
  }

  let lastError: PayPalApiError | null = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    let res: Response;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        res = await fetch(url, {
          method,
          headers,
          body,
          cache: "no-store",
          signal: controller.signal,
          // A redirect is a FAILURE, not a hop. None of these endpoints
          // redirects — PayPal's REST API answers directly, and so do the
          // offline emulator and the loopback PAYPAL_EMULATOR_PAYPAL_API_BASE
          // stand-in — so a 3xx here means something is answering for the
          // configured base that should not be. Following it would move the
          // request off the host apiRequestUrl() just pinned; undici drops
          // the Authorization header cross-origin, so the hop would arrive
          // unauthenticated and fail confusingly instead of loudly. The
          // refusal is named in the catch below — undici reports it as a
          // plain network error, so saying so is the whole of "loudly".
          redirect: "error",
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      // A refused redirect is a MISCONFIGURATION, not a blip. It went to the
      // transient branch below and was dialled `retries + 1` times, ~1s of
      // backoff apart, and then reported as `status: null, detail: "fetch
      // failed"` — the same words a DNS failure gets, from a fence that
      // exists to be unmistakable. The stand-in would answer the same 3xx to
      // every attempt anyway, so it is named and thrown on the first one.
      const refusedRedirect = isUnexpectedRedirect(err);
      const timedOut = err instanceof Error && err.name === "AbortError";
      lastError = new PayPalApiError({
        method,
        path,
        status: null,
        body: null,
        debugId: null,
        reason: refusedRedirect ? "redirect" : timedOut ? "timeout" : "network",
        detail: refusedRedirect
          ? `refused to follow a redirect away from the configured PayPal ` +
            `API base (${base}): something other than PayPal is answering ` +
            `for it`
          : timedOut
            ? `no response within ${timeoutMs}ms`
            : err instanceof Error
              ? err.message
              : String(err),
      });
      if (refusedRedirect) break;
      // Network failure or timeout — transient by definition; retry.
      if (attempt < retries) await sleep(backoffDelayMs(attempt));
      continue;
    }

    const rawText = await res.text().catch(() => "");

    // Bodies are not always JSON (204/202 empty, HTML error pages from
    // proxies) — parse defensively and keep the raw text either way.
    let data: unknown = {};
    if (rawText.trim()) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = rawText;
      }
    }
    // Read before the answer is recorded, so the recorded row gets the same
    // body fallback the thrown PayPalApiError does (#852).
    const debugId = paypalDebugId(res.headers, data);
    if (sent) {
      sent.answer = {
        status: res.status,
        rawText,
        debugId,
        headers: Object.fromEntries(res.headers),
      };
    }

    if (res.ok || init.allowStatuses?.includes(res.status)) {
      if (init.validate) {
        const problem = init.validate(data);
        if (problem) {
          throw new PayPalApiError({
            method,
            path,
            status: res.status,
            body: data,
            debugId,
            detail: `unexpected response shape: ${problem}`,
          });
        }
      }
      return { status: res.status, data: data as T, rawText, debugId };
    }

    const advisedMs = retryAfterMs(res);
    lastError = new PayPalApiError({
      method,
      path,
      status: res.status,
      body: data,
      debugId,
      // Carried out to the caller: poll mode backs off on its own clock and
      // must not retry sooner than PayPal asked.
      retryAfterMs: advisedMs,
    });

    // A token PayPal no longer honours — a rotated secret, a revoked app, or
    // a cached token that outlived its real lifetime. Re-exchange the pair
    // that issued it and try once more; the retry carries retryOn401: false,
    // so a PayPal that keeps saying 401 ends here.
    if (
      res.status === 401 &&
      init.token &&
      init.retryOn401 !== false &&
      bareTargetPath !== TOKEN_PATH
    ) {
      const fresh = await reauthenticate(init.token);
      // Same token back = the cache was not the problem; retrying would only
      // repeat the 401.
      if (fresh && fresh !== init.token) {
        return sendPayPalRequest<T>(
          path,
          {
            ...init,
            token: fresh,
            retryOn401: false,
            // Replay the idempotency key, so a re-authenticated POST is still
            // the same request to PayPal.
            requestId: headers["PayPal-Request-Id"] ?? init.requestId,
          },
          sent,
        );
      }
      throw lastError;
    }

    if (RETRYABLE_STATUSES.has(res.status) && attempt < retries) {
      // PayPal asked for longer than the whole retry budget: waiting it out
      // here would block the caller (a Server Action, a webhook forward) far
      // past any useful deadline, and retrying SOONER than asked just spends
      // the rate limit again. Surface the 429 instead — it carries
      // retryAfterMs, so a caller with its own clock (lib/poller.ts) can
      // honour the full delay.
      if (advisedMs !== null && advisedMs > MAX_RETRY_DELAY_MS) {
        const bodyText =
          typeof data === "string" ? data : data ? JSON.stringify(data) : "";
        throw new PayPalApiError({
          method,
          path,
          status: res.status,
          body: data,
          debugId,
          retryAfterMs: advisedMs,
          detail:
            (bodyText ? `${bodyText}. ` : "") +
            `Not retried: Retry-After asked for ${advisedMs / 1000}s, ` +
            `beyond the ${MAX_RETRY_DELAY_MS / 1000}s retry budget`,
        });
      }
      // Honour Retry-After in full when it fits; otherwise back off.
      await sleep(advisedMs ?? backoffDelayMs(attempt));
      continue;
    }
    throw lastError;
  }

  // Reached when every attempt failed at the network layer, and when the
  // redirect refusal above broke out of the loop on the first one.
  throw lastError;
}
