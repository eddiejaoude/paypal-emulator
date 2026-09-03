/**
 * Shared PayPal HTTP client — every request to the PayPal API (or the local
 * emulator) goes through paypalRequest().
 *
 * What it guarantees, so individual callers don't have to:
 *   • a per-attempt timeout (PayPal occasionally black-holes requests)
 *   • safe handling of JSON, empty (202/204), and non-JSON bodies
 *   • one normalized error shape (PayPalApiError) with PayPal's debug id
 *   • retries for 429 and transient 5xx / network failures
 *   • idempotency: POSTs always carry a PayPal-Request-Id, generated once and
 *     reused across retries, so a retried create can never double-create
 *   • the live-mode gate: mutations against api-m.paypal.com require the
 *     STUDIO_ALLOW_LIVE=true opt-in (see lib/env.ts)
 */

import "server-only";

import { randomUUID } from "node:crypto";
import { getApiBase, assertLiveMutationAllowed } from "@/lib/env";

export type PayPalHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Normalized error for any failed PayPal API call. */
export class PayPalApiError extends Error {
  /** HTTP status, or null for network/timeout failures. */
  readonly status: number | null;
  /** Parsed JSON error body when PayPal sent one, otherwise the raw text. */
  readonly body: unknown;
  readonly method: PayPalHttpMethod;
  readonly path: string;
  /** PayPal's correlation id (paypal-debug-id header), for support tickets. */
  readonly debugId: string | null;
  /**
   * The Retry-After the response carried, in ms — null when there was none.
   * Callers that poll on their own schedule (lib/poller.ts) need to see it:
   * the retries below are bounded by MAX_RETRY_DELAY_MS, so a rate limit
   * that outlives them has to be respected one level up.
   */
  readonly retryAfterMs: number | null;

  constructor(args: {
    method: PayPalHttpMethod;
    path: string;
    status: number | null;
    body: unknown;
    debugId: string | null;
    retryAfterMs?: number | null;
    detail?: string;
  }) {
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
  }

  /** The error body as a display string (raw text or serialized JSON). */
  rawBody(): string {
    if (typeof this.body === "string") return this.body;
    return this.body ? JSON.stringify(this.body) : "";
  }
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
  /** Extra retry attempts for 429/transient failures. Default 2. */
  retries?: number;
  /**
   * Runtime shape check for the parsed success body. Return a description of
   * what's wrong, or null when the payload is usable. Failures throw a
   * PayPalApiError so callers never propagate a half-shaped object.
   */
  validate?: (data: unknown) => string | null;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RETRIES = 2;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRY_DELAY_MS = 5_000;

/**
 * Verification and auth never mutate account state, so they stay available in
 * live mode without the opt-in — blocking them would break reads entirely.
 */
const LIVE_GATE_EXEMPT_PATHS = [
  "/v1/oauth2/token",
  "/v1/notifications/verify-webhook-signature",
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The response's Retry-After in ms, when it carried a usable one. */
function retryAfterMs(res: Response | null): number | null {
  const seconds = Number(res?.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

function retryDelayMs(attempt: number, res: Response | null): number {
  const advised = retryAfterMs(res);
  if (advised !== null) return Math.min(advised, MAX_RETRY_DELAY_MS);
  return Math.min(300 * 2 ** attempt, MAX_RETRY_DELAY_MS);
}

/**
 * Perform one PayPal API request with timeout, retries, idempotency, and
 * normalized errors. `path` is the API path incl. query string ("/v2/...").
 */
export async function paypalRequest<T = unknown>(
  path: string,
  init: PayPalRequestInit = {},
): Promise<PayPalResponse<T>> {
  const method = init.method ?? "GET";
  const timeoutMs = init.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retries = init.retries ?? DEFAULT_RETRIES;

  const bareTargetPath = path.split("?")[0];
  if (!LIVE_GATE_EXEMPT_PATHS.includes(bareTargetPath)) {
    await assertLiveMutationAllowed(method);
  }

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

  const url = `${await getApiBase()}${path}`;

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
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      // Network failure or timeout — transient by definition; retry.
      lastError = new PayPalApiError({
        method,
        path,
        status: null,
        body: null,
        debugId: null,
        detail:
          err instanceof Error && err.name === "AbortError"
            ? `no response within ${timeoutMs}ms`
            : err instanceof Error
              ? err.message
              : String(err),
      });
      if (attempt < retries) await sleep(retryDelayMs(attempt, null));
      continue;
    }

    const debugId = res.headers.get("paypal-debug-id");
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
            detail: `unexpected response shape — ${problem}`,
          });
        }
      }
      return { status: res.status, data: data as T, rawText, debugId };
    }

    lastError = new PayPalApiError({
      method,
      path,
      status: res.status,
      body: data,
      debugId,
      // Carried out to the caller: poll mode backs off on its own clock and
      // must not retry sooner than PayPal asked.
      retryAfterMs: retryAfterMs(res),
    });

    if (RETRYABLE_STATUSES.has(res.status) && attempt < retries) {
      await sleep(retryDelayMs(attempt, res));
      continue;
    }
    throw lastError;
  }

  // Only reachable when every attempt failed at the network layer.
  throw lastError;
}
